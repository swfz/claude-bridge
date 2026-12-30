import { afterEach, beforeEach, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { zstdCompressSync } from 'zlib';
import {
  codexContextUsage,
  codexToolUses,
  createCodexParser,
  isCodexMessageLine,
  splitUnifiedDiff,
  stripCodexFilesHeader,
} from '../server/codex-messages.js';
import { collectCodexThreads, normalizeCodexMeta } from '../server/codex-files.js';
import {
  clearCodexScanCache,
  CodexWatcher,
  findCodexSession,
  listRecentCodexSessions,
  loadCodexHistory,
} from '../server/codex-sessions.js';

const A = '01a2c000-0000-7000-8000-00000000000a';
const B = '01a2c000-0000-7000-8000-00000000000b';
const NOW = Date.parse('2026-12-31T00:00:00Z');

const rec = (ordinal, type, payload) => ({
  timestamp: `2026-12-30T00:00:${String(ordinal).padStart(2, '0')}Z`,
  ordinal,
  type,
  payload,
});
const event = (ordinal, payload) => rec(ordinal, 'event_msg', payload);
const item = (ordinal, value) => event(ordinal, { type: 'item_completed', item: value });
const user = (ordinal, text) =>
  item(ordinal, { type: 'UserMessage', id: `u${ordinal}`, content: [{ type: 'text', text }] });
const agent = (ordinal, text) =>
  item(ordinal, { type: 'AgentMessage', id: `a${ordinal}`, content: [{ type: 'Text', text }] });
const meta = (id, extra = {}, ordinal = 0) =>
  rec(ordinal, 'session_meta', { id, cwd: '/w/app', source: 'cli', ...extra });
const toJsonl = (records) => records.map((r) => `${JSON.stringify(r)}\n`).join('');

let codexDir;
beforeEach(() => {
  clearCodexScanCache();
  codexDir = mkdtempSync(join(tmpdir(), 'codex-'));
});
afterEach(() => rmSync(codexDir, { recursive: true, force: true }));

function write(name, records, { zst = false, at = NOW - 60 * 60 * 1000 } = {}) {
  const path = join(codexDir, 'sessions', '2026', '12', '30', `rollout-${name}.jsonl${zst ? '.zst' : ''}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, zst ? zstdCompressSync(Buffer.from(toJsonl(records))) : toJsonl(records));
  utimesSync(path, new Date(at), new Date(at));
  return path;
}
const list = (options) => listRecentCodexSessions({ codexDir, now: NOW, ...options });
const contents = (messages) => messages.map((m) => m.content);

describe('codex-messages', () => {
  const parse = (...records) => {
    const parser = createCodexParser();
    return records.flatMap((r) => parser.push(r));
  };

  it('発言・思考・応答を役割ごとのメッセージにする', () => {
    const messages = parse(
      user(1, '直して'),
      item(2, { type: 'Reasoning', id: 'r2', summary_text: ['調べる'] }),
      item(3, { type: 'Reasoning', id: 'r3', summary_text: [] }),
      agent(4, '直した'),
    );
    assert.deepEqual(
      messages.map((m) => [m.role, m.content, m.uuid]),
      [
        ['human', '直して', 'u1'],
        ['thinking', '調べる', 'r2'],
        ['assistant', '直した', 'a4'],
      ],
    );
  });

  it('タグで始まる発言は人の発言にせず、同じ内容の response_item や未知のレコードは無視する', () => {
    const [message, ...rest] = parse(
      user(1, '<heartbeat>定期実行</heartbeat>'),
      rec(2, 'response_item', { type: 'message', role: 'user', content: [] }),
      item(3, { type: 'Unknown', id: 'x' }),
      {},
      null,
    );
    assert.deepEqual(message.sender, { kind: 'system' });
    assert.equal(rest.length, 0);
  });

  it('添付の前置きを外し、画像はパスで示す', () => {
    const text = '# Files mentioned by the user:\n\n## a.jpg: /p/a.jpg\n\n## My request for Codex:\nこれを見て';
    assert.equal(stripCodexFilesHeader(text), 'これを見て');
    assert.equal(
      stripCodexFilesHeader('# Files mentioned by the user:\n見出し無し'),
      '# Files mentioned by the user:\n見出し無し',
    );
    const content = [{ type: 'text', text }, { type: 'local_image', path: '/p/a.jpg' }, { type: 'image' }];
    assert.equal(
      parse(item(1, { type: 'UserMessage', id: 'u', content }))[0].content,
      'これを見て\n\n添付: `/p/a.jpg`\n\n（画像）',
    );
  });

  it('コマンドは本体だけを出し、失敗にはツール行の印を付ける', () => {
    const command = ['/bin/zsh', '-lc', 'pnpm test'];
    const run = (extra) => parse(item(1, { type: 'CommandExecution', id: 'c', command, ...extra }));
    const [tool, failed] = run({ status: 'completed', exit_code: 2 });
    assert.equal(tool.toolUses[0].name, 'Bash');
    assert.equal(tool.toolUses[0].input.command, 'pnpm test');
    assert.deepEqual(failed.results, [{ id: 'c', error: true }]);
    assert.equal(run({ status: 'completed', exit_code: 0 }).length, 1);
    assert.equal(codexToolUses({ type: 'CommandExecution', id: 'c', command: ['ls', '-a'] })[0].summary, 'ls -a');
  });

  it('ファイル変更は 1 ファイル 1 ツールにする', () => {
    const tools = codexToolUses({
      type: 'FileChange',
      id: 'f',
      changes: {
        '/w/new.js': { type: 'add', content: 'x' },
        '/w/old.js': { type: 'delete', content: 'y' },
        '/w/a.js': { type: 'update', unified_diff: '@@ -1,2 +1,2 @@\n k\n-a\n+b\n', move_path: '/w/b.js' },
      },
    });
    assert.deepEqual(
      tools.map((t) => [t.id, t.name, t.summary]),
      [
        ['f:0', 'Write', 'new.js'],
        ['f:1', 'Delete', 'old.js'],
        ['f:2', 'Edit', 'b.js'],
      ],
    );
    assert.deepEqual(tools[2].input, { file_path: '/w/b.js', old_string: 'k\na', new_string: 'k\nb' });
  });

  it('差分の見出しと「改行なし」の注記は中身に数えない', () => {
    const diff = '--- a\n+++ b\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n';
    assert.deepEqual(splitUnifiedDiff(diff), { old_string: 'a', new_string: 'b' });
    assert.deepEqual(splitUnifiedDiff(undefined), { old_string: '', new_string: '' });
  });

  it('MCP・画像・Web の検索と閲覧をツール行にし、待機は出さない', () => {
    const name = (value) => codexToolUses({ id: 'i', ...value }).map((t) => t.name);
    assert.deepEqual(name({ type: 'McpToolCall', server: 's', tool: 't' }), ['mcp__s__t']);
    assert.deepEqual(name({ type: 'ImageView', path: '/p/a.png' }), ['Read']);
    assert.deepEqual(name({ type: 'Extension', kind: 'web.search', query: 'q', action: {} }), ['WebSearch']);
    assert.deepEqual(name({ type: 'Extension', kind: 'web.search', action: { url: 'https://e.com' } }), ['WebFetch']);
    assert.deepEqual(name({ type: 'Extension', kind: 'clock.sleep' }), []);
  });

  it('使用量はキャッシュ分を引いた内訳にし、以後の応答に付ける', () => {
    const info = {
      last_token_usage: { input_tokens: 100, cached_input_tokens: 70, cache_write_input_tokens: 10, output_tokens: 5 },
      model_context_window: 1000,
    };
    const messages = parse(
      rec(1, 'turn_context', { model: 'gpt-x' }),
      agent(2, '前'),
      event(3, { type: 'token_count', info }),
      agent(4, '後'),
    );
    assert.equal(messages[0].contextUsage, undefined);
    assert.deepEqual(messages[1].contextUsage, {
      inputTokens: 20,
      cacheCreationTokens: 10,
      cacheReadTokens: 70,
      outputTokens: 5,
      contextTokens: 100,
      contextWindow: 1000,
      model: 'gpt-x',
    });
    assert.equal(codexContextUsage(null), null);
  });

  it('会話に要る行だけを通す', () => {
    assert.equal(isCodexMessageLine(JSON.stringify(user(1, 'a'))), true);
    assert.equal(isCodexMessageLine(JSON.stringify(rec(1, 'response_item', { type: 'message' }))), false);
  });
});

describe('codex-files', () => {
  it('session_meta 以外・ID が不正なものは null', () => {
    assert.equal(normalizeCodexMeta({ id: A }), null);
    assert.equal(normalizeCodexMeta(meta('../../etc/passwd')), null);
    assert.equal(normalizeCodexMeta(meta(A, { source: null })).subagent, false);
  });

  it('同じログの圧縮前と圧縮後が両方あれば圧縮前だけを使う', async () => {
    write(`2026-12-30T00-00-00-${A}`, [meta(A)], { zst: true });
    write(`2026-12-30T00-00-00-${A}`, [meta(A)]);
    const files = (await collectCodexThreads(codexDir)).get(A);
    assert.deepEqual(
      files.map((f) => f.compressed),
      [false],
    );
  });
});

describe('listRecentCodexSessions', () => {
  it('行に要る情報をまとめ、名前は索引の新しい行を使う', async () => {
    write(`2026-12-30T00-00-00-${A}`, [
      meta(A, { git: { branch: 'feat/x' } }),
      user(1, '最初の依頼'),
      user(2, '次の依頼'),
      agent(3, '進めてよいですか？'),
      event(4, { type: 'task_complete' }),
    ]);
    writeFileSync(
      join(codexDir, 'session_index.jsonl'),
      `${JSON.stringify({ id: A, thread_name: '古い' })}\n${JSON.stringify({ id: A, thread_name: '新しい' })}\n`,
    );
    const [s, ...rest] = await list();
    assert.equal(rest.length, 0);
    assert.equal(s.agent, 'codex');
    assert.equal(s.projectDir, null);
    assert.deepEqual(
      [s.sessionId, s.cwd, s.gitBranch, s.title, s.firstUserMessage, s.lastUserMessage, s.lastAssistantMessage],
      [A, '/w/app', 'feat/x', '新しい', '最初の依頼', '次の依頼', '進めてよいですか？'],
    );
    assert.equal(s.lastAssistantQuestion, true);
    assert.equal(s.turnState, 'ended');
  });

  it('サブエージェント・やり取りの無いもの・旧形式は出さず、codex exec は指定時だけ出す', async () => {
    const id = (n) => `01a2c000-0000-7000-8000-0000000001${n}`;
    write(`2026-12-30T00-00-01-${id('01')}`, [
      meta(id('01'), { source: { subagent: { other: 'guardian' } } }),
      user(1, 'a'),
    ]);
    write(`2026-12-30T00-00-02-${id('02')}`, [meta(id('02'))]);
    write(`2026-12-30T00-00-03-${id('03')}`, [{ id: id('03'), instructions: null }]);
    write(`2026-12-30T00-00-04-${id('04')}`, [meta(id('04'), { source: 'exec' }), user(1, 'a')]);
    assert.deepEqual(await list(), []);
    assert.deepEqual(
      (await list({ includeHeadless: true })).map((s) => s.sessionId),
      [id('04')],
    );
  });

  it('期間・件数で絞り、Star を付けたものは必ず返す', async () => {
    write(`2026-12-30T00-00-00-${A}`, [meta(A), user(1, 'a')], { at: NOW - 40 * 86400000 });
    write(`2026-12-30T00-00-01-${B}`, [meta(B), user(1, 'b')]);
    const ids = async (options) => (await list(options)).map((s) => s.sessionId);
    assert.deepEqual(await ids(), [B]);
    assert.deepEqual(await ids({ limit: 0 }), []);
    assert.deepEqual(await ids({ limit: 1, includeSessionIds: [A] }), [B, A]);
    assert.deepEqual(await ids({ period: { from: '2026-11-20', to: '2026-11-23' } }), [A]);
  });

  it('圧縮したログも読め、追記されたら結果が変わる', async () => {
    write(`2026-12-30T00-00-00-${A}`, [meta(A), user(1, '圧縮')], { zst: true });
    const path = write(`2026-12-30T00-00-01-${B}`, [meta(B), user(1, 'b')]);
    assert.deepEqual((await list()).map((s) => s.firstUserMessage).sort(), ['b', '圧縮'].sort());
    appendFileSync(path, toJsonl([agent(2, '追記')]));
    const again = await list();
    assert.equal(again.find((s) => s.sessionId === B).lastAssistantMessage, '追記');
    assert.equal(again.find((s) => s.sessionId === A).firstUserMessage, '圧縮');
  });

  it('応答中かもしれない間は「途中で止まった」にしない', async () => {
    const records = [meta(A), user(1, 'a'), event(2, { type: 'task_started' })];
    write(`2026-12-30T00-00-00-${A}`, records, { at: NOW - 60_000 });
    assert.equal((await list())[0].turnState, null);
    assert.equal((await list({ now: NOW + 3_600_000 }))[0].turnState, 'midway');
  });

  it('Codex を使っていなければ空', async () => {
    assert.deepEqual(await listRecentCodexSessions({ codexDir: join(codexDir, 'none') }), []);
  });
});

describe('loadCodexHistory / findCodexSession', () => {
  it('続きのファイルは、巻き戻された分を除いて前のファイルにつなげる', async () => {
    write(`2026-12-30T00-00-00-${A}`, [meta(A), user(1, '一'), agent(2, '二'), user(3, '取り消し')], { zst: true });
    const base = { thread_id: A, end_ordinal_exclusive: 3 };
    write(`2026-12-30T01-00-00-${A}_${B}`, [meta(A, { history_base: base }, 3), user(4, '三')]);
    assert.deepEqual(contents(await loadCodexHistory(A, { codexDir })), ['一', '二', '三']);
  });

  it('フォークは分岐点までの元の会話を含み、元の会話には影響しない', async () => {
    write(`2026-12-30T00-00-00-${A}`, [meta(A), user(1, '共通'), user(2, '元だけ')]);
    const base = { thread_id: A, end_ordinal_exclusive: 2 };
    write(`2026-12-30T01-00-00-${B}`, [meta(B, { history_base: base }, 2), user(3, '分岐だけ')]);
    assert.deepEqual(contents(await loadCodexHistory(B, { codexDir })), ['共通', '分岐だけ']);
    assert.deepEqual(contents(await loadCodexHistory(A, { codexDir })), ['共通', '元だけ']);
  });

  it('壊れた行・元のファイルが無い分岐・無い会話でも落ちない', async () => {
    const base = { thread_id: B, end_ordinal_exclusive: 9 };
    const path = write(`2026-12-30T00-00-00-${A}`, [meta(A, { history_base: base }), user(1, 'a')]);
    appendFileSync(path, '{"type":"event_msg","payload":{"type":"item_completed",壊れ\n');
    assert.deepEqual(contents(await loadCodexHistory(A, { codexDir })), ['a']);
    assert.deepEqual(await loadCodexHistory(B, { codexDir }), []);
  });

  it('会話 ID だけから開き、不正な ID は探さない', async () => {
    write(`2026-12-30T00-00-00-${A}`, [meta(A), user(1, 'a')]);
    assert.deepEqual(await findCodexSession(A, { codexDir }), { cwd: '/w/app', title: '' });
    assert.equal(await findCodexSession(B, { codexDir }), null);
    assert.equal(await findCodexSession('../../x', { codexDir }), null);
  });
});

describe('CodexWatcher', () => {
  const until = async (check) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      assert.ok(Date.now() < deadline, '新着が届かない');
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  it('開いた後の新着だけを配り、続きのファイルにも付いていき、止めたら配らない', async () => {
    const path = write(`2026-12-30T00-00-00-${A}`, [meta(A), user(1, '既存')]);
    const got = [];
    const watcher = new CodexWatcher({ codexDir, pollMs: 5, rescanEvery: 1 });
    await watcher.start({ bridgeSessionId: 'tab', threadId: A, onMessage: (m) => got.push(m) });

    // 書きかけの行は、改行まで届いてから 1 回だけ配る
    const line = toJsonl([agent(2, '新着')]);
    appendFileSync(path, line.slice(0, 40));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(got.length, 0);
    appendFileSync(path, line.slice(40));
    await until(() => got.length === 1);
    assert.deepEqual([got[0].type, got[0].bridgeSessionId, got[0].content], ['chat_message', 'tab', '新着']);

    // 続きのファイルは番号が巻き戻って始まる（2 が書き直される）
    const base = { thread_id: A, end_ordinal_exclusive: 2 };
    write(`2026-12-30T01-00-00-${A}_${B}`, [meta(A, { history_base: base }, 1), user(2, '続き')]);
    await until(() => got.length === 2);
    assert.equal(got[1].content, '続き');

    watcher.stop('tab');
    write(`2026-12-30T01-00-00-${A}_${B}`, [meta(A, { history_base: base }, 1), user(2, '続き'), user(3, '停止後')]);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(got.length, 2);
  });

  it('同じログが圧縮されても配り直さない', async () => {
    const name = `2026-12-30T00-00-00-${A}`;
    const path = write(name, [meta(A), user(1, '既存')]);
    const got = [];
    const watcher = new CodexWatcher({ codexDir, pollMs: 5, rescanEvery: 1 });
    await watcher.start({ bridgeSessionId: 'tab', threadId: A, onMessage: (m) => got.push(m) });
    write(name, [meta(A), user(1, '既存')], { zst: true });
    rmSync(path);
    await new Promise((r) => setTimeout(r, 60));
    write(name, [meta(A), user(1, '既存'), agent(2, '再開後')]);
    await until(() => got.length > 0);
    assert.deepEqual(contents(got), ['再開後']);
    watcher.stop('tab');
  });
});
