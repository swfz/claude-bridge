import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createSearchIndex, excerptAround, parseTerms, searchableText, snippetAround } from '../server/search-index.js';

const line = (record) => JSON.stringify(record) + '\n';
const human = (text, extra = {}) =>
  line({
    type: 'user',
    timestamp: '2026-12-01T00:00:00Z',
    cwd: '/repo/a-b',
    message: { role: 'user', content: text },
    ...extra,
  });
const reply = (text) =>
  line({
    type: 'assistant',
    timestamp: '2026-12-01T00:00:01Z',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });

let root;
let dir;
let index;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cb-search-'));
  dir = join(root, 'projects');
  await mkdir(join(dir, '-repo-a-b'), { recursive: true });
  index = createSearchIndex(join(root, 'search.db'), { dir });
});
afterEach(async () => {
  index.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const pathOf = (id) => join(dir, '-repo-a-b', `${id}.jsonl`);
async function session(id, content, daysAgo = 0) {
  await writeFile(pathOf(id), content);
  const at = new Date(Date.now() - daysAgo * 86400e3);
  await utimes(pathOf(id), at, at);
}
const find = async (query, options) => {
  const result = await index.refreshAndSearch(query, { waitMs: 20000, ...options });
  return result.sessions.map((s) => s.sessionId);
};

describe('会話の検索', () => {
  it('日本語の文の途中の語で引け、新しい順に返す', async () => {
    await session('old', human('ヒートマップの集計を直して'), 3);
    await session('new', reply('活動ヒートマップを直しました'), 1);
    await session('other', human('別の話'));
    assert.deepEqual(await find('ヒートマップ'), ['new', 'old']);
  });

  it('2 文字以下の語も引け、LIKE の記号は文字として扱う', async () => {
    await session('a', human('来期の予算の話'));
    await session('b', human('達成率 5% です'));
    assert.deepEqual(await find('予算'), ['a']);
    assert.deepEqual(await find('5%'), ['b']);
    assert.deepEqual(await find('_'), []);
  });

  it('FTS の構文に見える文字列もそのまま探す', async () => {
    await session('a', human('NEAR("x" AND y) と書く'));
    assert.deepEqual(await find('"x"'), ['a']);
    assert.deepEqual(await find('near("x"'), ['a']);
  });

  it('複数の語は、別々の発言にあっても同じセッションなら当たる', async () => {
    await session('both', human('DuckDB はどう') + reply('SQLite がよいです'));
    await session('one', human('DuckDB だけ'));
    assert.deepEqual(await find('duckdb sqlite'), ['both']);
  });

  it('見出しと抜粋を返す', async () => {
    await session('a', human('最初の依頼') + reply('SQLite の FTS5 を使います') + human('SQLite で進めて'));
    const { sessions, total, indexing } = await index.refreshAndSearch('sqlite fts5', { waitMs: 20000 });
    assert.equal(total, 1);
    assert.equal(sessions[0].matchCount, 2);
    assert.equal(indexing, null);
    assert.equal(sessions[0].projectDir, '-repo-a-b');
    assert.equal(sessions[0].cwd, '/repo/a-b');
    assert.equal(sessions[0].title, '最初の依頼');
    // 多くの語を含む発言が先
    assert.deepEqual(
      sessions[0].matches.map((m) => [m.role, m.text]),
      [
        ['assistant', 'SQLite の FTS5 を使います'],
        ['human', 'SQLite で進めて'],
      ],
    );
  });

  it('タイトルでも引ける（抜粋には出さない）', async () => {
    await session('a', line({ type: 'custom-title', customTitle: '四半期レビュー' }) + human('はじめ'));
    const { sessions } = await index.refreshAndSearch('四半期', { waitMs: 20000 });
    assert.equal(sessions[0].title, '四半期レビュー');
    assert.deepEqual(sessions[0].matches, []);
  });

  it('作業中に送った指示が user レコードとしても残っていても、抜粋には 1 回だけ出す', async () => {
    const queued = line({ type: 'queue-operation', operation: 'enqueue', content: '追加の依頼' });
    await session('a', human('はじめ') + queued + human('追加の依頼'));
    const { sessions } = await index.refreshAndSearch('追加の', { waitMs: 20000 });
    assert.equal(sessions[0].matches.length, 1);
  });

  it('claude -p のセッションは指定したときだけ含める', async () => {
    await session('batch', human('定期の集計', { entrypoint: 'sdk-cli' }));
    await session('cli', human('手元の集計', { entrypoint: 'cli' }));
    assert.deepEqual(await find('集計'), ['cli']);
    assert.deepEqual((await find('集計', { includeHeadless: true })).sort(), ['batch', 'cli']);
  });

  it('空の検索語は何も返さず、limit を超えた分は件数だけ返す', async () => {
    await session('a', human('共通の語'), 2);
    await session('b', human('共通の語'), 1);
    assert.deepEqual(await find('  '), []);
    const { sessions, total } = await index.refreshAndSearch('共通の', { waitMs: 20000, limit: 1 });
    assert.deepEqual([sessions.map((s) => s.sessionId), total], [['b'], 2]);
  });
});

describe('セッション ID での検索', () => {
  const ID = 'abcd1234-0000-4000-8000-000000000001';
  const find = async (query) => (await index.refreshAndSearch(query, { waitMs: 20000 })).sessions;
  const idsOf = async (query) => (await find(query)).map((s) => s.sessionId);

  it('全体でも先頭 8 文字でも引け、ID に触れているだけの新しい会話より上に出す', async () => {
    await session(ID, human('最初の依頼') + reply('最後の応答'), 5);
    await session('other', human(`${ID} の続きをやって`));
    for (const query of [ID, ID.toUpperCase(), 'abcd1234']) assert.deepEqual(await idsOf(query), [ID, 'other']);
    const [first, second] = await find(ID);
    assert.equal(first.idMatch, true);
    assert.equal(second.idMatch, false);
    // 発言には当たっていないので、最後の発言を手がかりに出す
    assert.equal(first.matchCount, 0);
    assert.deepEqual(
      first.matches.map((m) => m.text),
      ['最後の応答'],
    );
  });

  it('短すぎる語と、先頭以外の一致では引かない', async () => {
    await session(ID, human('依頼'));
    assert.deepEqual(await idsOf('abcd123'), []);
    assert.deepEqual(await idsOf('0000-4000-8000'), []);
  });

  it('ほかの語と組み合わせると、その語が会話にあるときだけ当たる', async () => {
    await session(ID, human('集計の依頼'));
    assert.deepEqual(await idsOf('abcd1234 集計の'), [ID]);
    assert.deepEqual(await idsOf('abcd1234 無い語句'), []);
  });

  it('claude -p のセッションも、ID で名指ししたときは出す', async () => {
    await session(ID, human('依頼の本文', { entrypoint: 'sdk-cli' }));
    assert.deepEqual(await idsOf('依頼の本文'), []);
    assert.deepEqual(await idsOf(ID), [ID]);
  });
});

describe('前後のやり取り', () => {
  const contextOf = async (query) => {
    const { sessions } = await index.refreshAndSearch(query, { waitMs: 20000 });
    return index.context(
      query,
      sessions[0].matches.map((m) => m.id),
    );
  };
  const texts = (groups) => groups.map((g) => g.map((m) => (m.hit ? `[${m.text}]` : m.text)));
  const numbered = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `発言${from + i}`);

  it('当たった発言の前後 3 件ずつを会話の順で返す（タイトルは挟まない）', async () => {
    const title = line({ type: 'ai-title', aiTitle: '題' });
    await session(
      'a',
      numbered(1, 5)
        .map((t) => human(t))
        .join('') +
        title +
        reply('目印の話') +
        numbered(6, 10).map(reply).join(''),
    );
    await session('b', human('別のセッション'));
    assert.deepEqual(texts(await contextOf('目印')), [[...numbered(3, 5), '[目印の話]', ...numbered(6, 8)]]);
  });

  it('近い箇所は 1 つにまとめ、離れた箇所は分ける', async () => {
    const near = human('目印A') + human('間') + human('目印B');
    await session('a', near + numbered(1, 9).map(reply).join('') + human('目印C'));
    assert.deepEqual(texts(await contextOf('目印')), [
      ['[目印A]', '間', '[目印B]', ...numbered(1, 3)],
      [...numbered(7, 9), '[目印C]'],
    ]);
  });

  it('続けて 2 回入った同じ指示は 1 回だけ出し、改行は残す', async () => {
    const queued = line({ type: 'queue-operation', operation: 'enqueue', content: '追加の\n依頼' });
    await session('a', queued + human('追加の\n依頼') + reply('はい'));
    assert.deepEqual(texts(await contextOf('追加の')), [['[追加の\n依頼]', 'はい']]);
  });

  it('同じ指示が続くときは、検索が返した id の方を残す', async () => {
    const queued = line({ type: 'queue-operation', operation: 'enqueue', content: '追加の依頼' });
    await session('a', queued + human('追加の依頼') + reply('はい'));
    const { sessions } = await index.refreshAndSearch('追加の', { waitMs: 20000 });
    const id = sessions[0].matches[0].id;
    assert.ok(index.context('追加の', [id])[0].some((m) => m.id === id));
  });

  it('不正な ID・無い ID は無視する', async () => {
    await session('a', human('目印'));
    await index.refresh();
    assert.deepEqual(index.context('目印', [999, -1, '1', null, 1.5]), []);
    assert.deepEqual(index.context('目印', 'x'), []);
    assert.deepEqual(index.context(undefined, undefined), []);
  });
});

describe('索引の更新', () => {
  const countOf = async (query) => {
    const { sessions } = await index.refreshAndSearch(query, { waitMs: 20000 });
    return sessions[0]?.matches.length ?? 0;
  };

  it('追記分だけを足し、書きかけの行は改行が付いてから入れる', async () => {
    await session('a', human('最初の発言'));
    assert.equal(await countOf('発言'), 1);
    await appendFile(pathOf('a'), human('次の発言') + human('書きかけの発言').trimEnd());
    assert.equal(await countOf('発言'), 2);
    await appendFile(pathOf('a'), '\n');
    assert.equal(await countOf('発言'), 3);
  });

  it('開き直しても二重に入らない', async () => {
    await session('a', human('最初の発言'));
    assert.equal(await countOf('発言'), 1);
    index.close();
    index = createSearchIndex(join(root, 'search.db'), { dir });
    assert.equal(await countOf('発言'), 1);
  });

  it('2 つのサーバーが同時に更新しても二重に入らない', async () => {
    await session('a', human('最初の発言'));
    const other = createSearchIndex(join(root, 'search.db'), { dir });
    await Promise.all([index.refresh(), other.refresh()]);
    other.close();
    assert.equal(await countOf('発言'), 1);
  });

  it('書き換わって縮んだファイルは入れ直し、消えたファイルは外す', async () => {
    await session('a', human('古い内容です。少し長めの文章') + human('続き'));
    await session('b', human('残る内容'));
    assert.deepEqual(await find('古い内容'), ['a']);
    await session('a', human('新しい'));
    assert.deepEqual(await find('古い内容'), []);
    assert.deepEqual(await find('新しい'), ['a']);
    await rm(pathOf('a'));
    assert.deepEqual(await find('新しい'), []);
    assert.deepEqual(await find('残る内容'), ['b']);
  });

  it('一覧が 0 件のとき（置き場が読めないなど）は索引を消さない', async () => {
    await session('a', human('残したい'));
    assert.deepEqual(await find('残したい'), ['a']);
    await rm(dir, { recursive: true });
    assert.equal((await index.refreshAndSearch('残したい', { waitMs: 20000 })).total, 1);
  });

  it('本文が多いファイルは分けて書いても全部入る', async () => {
    const body = Array.from({ length: 30 }, (_, i) => human(`番号${i}番 ${'あ'.repeat(9000)}`)).join('');
    await session('a', body);
    assert.deepEqual(await find('番号0番'), ['a']);
    assert.deepEqual(await find('番号29番'), ['a']);
  });

  it('更新が終わらなければ、途中の結果に進み具合を添えて返す', async () => {
    await Promise.all(Array.from({ length: 200 }, (_, i) => session(`s${i}`, human('最初の発言'))));
    const partial = await index.refreshAndSearch('発言', { waitMs: 0 });
    assert.equal(partial.indexing.total, 200);
    assert.ok(partial.total < 200);
    await index.refresh();
    const done = await index.refreshAndSearch('発言', { waitMs: 20000 });
    assert.deepEqual([done.total, done.indexing], [200, null]);
  });

  it('壊れた行があっても続きを入れる', async () => {
    await session('a', '{"type":"user", broken\n' + human('その後の発言'));
    assert.equal(await countOf('その後'), 1);
  });
});

describe('searchableText', () => {
  const user = (content, extra) => ({ type: 'user', message: { content }, ...extra });
  it('人の発言・応答・タイトル・作業中に送った指示を拾う', () => {
    assert.deepEqual(searchableText(user('依頼')), { role: 'human', text: '依頼' });
    assert.deepEqual(searchableText({ type: 'ai-title', aiTitle: '題' }), { role: 'title', text: '題' });
    assert.deepEqual(searchableText({ type: 'queue-operation', operation: 'enqueue', content: '追加' }), {
      role: 'human',
      text: '追加',
    });
    assert.deepEqual(
      searchableText(user('<command-name>/ship</command-name><command-args>main</command-args>'))?.text,
      '/ship main',
    );
  });
  it('差し込まれたもの・ツールの結果・空の本文は拾わない', () => {
    assert.equal(searchableText(user('展開', { isMeta: true })), null);
    assert.equal(searchableText(user('要約', { isCompactSummary: true })), null);
    assert.equal(searchableText(user([{ type: 'tool_result', content: 'x' }])), null);
    assert.equal(
      searchableText({
        type: 'queue-operation',
        operation: 'enqueue',
        content: '<task-notification>x</task-notification>',
      }),
      null,
    );
    assert.equal(searchableText({ type: 'queue-operation', operation: 'remove' }), null);
    assert.equal(searchableText({ type: 'system' }), null);
    assert.equal(searchableText(null), null);
  });
  it('長い本文は切る', () => assert.equal(searchableText(user('あ'.repeat(30000))).text.length, 20000));
});

describe('parseTerms / snippetAround', () => {
  it('空白（全角も）で区切り、重複と多すぎる語を落とす', () => {
    assert.deepEqual(parseTerms(' DuckDB　sqlite duckdb '), ['duckdb', 'sqlite']);
    assert.equal(parseTerms('a b c d e f g h i j').length, 8);
    assert.deepEqual(parseTerms(null), []);
  });
  it('語の周りを切り出して改行を潰す', () => {
    const text = `${'前'.repeat(100)}\n\n目印${'後'.repeat(300)}`;
    const snippet = snippetAround(text, ['目印']);
    assert.match(snippet, /^…前+ 目印後+…$/);
    assert.equal(snippetAround('短い\n文', ['文']), '短い 文');
    // 収まる長さなら、語が後ろにあっても前を削らない
    assert.equal(excerptAround('あいうえお', ['お'], { before: 1, length: 5 }), 'あいうえお');
  });
});
