import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { accumulateRecord, emptyEntry, getAnalytics } from '../server/analytics.js';
import { UNSPLIT_SKILL, estimateTokens, listingChunks, listingSig } from '../server/skill-cost.js';

const MIN = 60 * 1000;
const BASE = new Date(2026, 10, 18, 12, 0, 0).getTime();
const at = (min) => new Date(BASE + min * MIN).toISOString();
const DAY = '2026-11-18';
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

const listing = (lines, { initial = true, names = true } = {}) => ({
  type: 'attachment',
  timestamp: at(0),
  attachment: {
    type: 'skill_listing',
    content: lines.map(([name, desc]) => `- ${name}: ${desc}`).join('\n'),
    skillCount: lines.length,
    isInitial: initial,
    ...(names ? { names: lines.map(([name]) => name) } : {}),
  },
});
let seq = 0;
const request = (min, extra = {}) => ({
  type: 'assistant',
  timestamp: at(min),
  requestId: `req-${++seq}`,
  message: {
    id: `msg-${seq}`,
    model: 'claude-opus',
    role: 'assistant',
    content: [{ type: 'text', text: 'はい' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  },
  ...extra,
});
const body = (min, name, text) => ({
  type: 'user',
  isMeta: true,
  timestamp: at(min),
  invokedSkill: { name, path: `userSettings:${name}` },
  message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: /s/${name}\n\n${text}` }] },
});
const compact = (min) => ({ type: 'system', subtype: 'compact_boundary', timestamp: at(min) });

function run(records) {
  const entry = emptyEntry();
  const listings = {};
  for (const record of records) accumulateRecord(record, entry, { listings });
  return { entry, listings, day: entry.skillCost[DAY] };
}
// 日ごとの一覧の送信を、スキル名 -> [固定トークン, 送信数] に開く
function resident({ day, listings }) {
  const out = {};
  for (const [sig, count] of Object.entries(day?.listing || {})) {
    for (const [name, tokens] of Object.entries(listings[sig])) {
      const cell = (out[name] ||= [0, 0]);
      cell[0] += tokens * count;
      cell[1] += count;
    }
  }
  return out;
}

describe('estimateTokens', () => {
  it('ASCII は 4 文字で 1、それ以外は 1 文字で 1 とみなす', () => {
    assert.equal(estimateTokens('abcdefgh'), 2);
    assert.equal(estimateTokens('日本語'), 3);
    assert.equal(estimateTokens('ab日本'), 3);
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens(null), 0);
  });
});

describe('listingChunks', () => {
  it('names と行の並びが合えばスキルごとに分ける（プラグイン名・別名・複数行の description も）', () => {
    const chunks = listingChunks({
      content: '- commit: コミット\n- slack:send: 送る\n  続きの行\n- ship-local (ship): 出す',
      names: ['commit', 'slack:send', 'ship-local (ship)'],
    });
    assert.deepEqual(
      chunks.map(([name]) => name),
      ['commit', 'slack:send', 'ship-local (ship)'],
    );
    assert.equal(chunks[1][1], estimateTokens('- slack:send: 送る\n  続きの行'));
  });

  it('names が無い・並びが合わないときは分けずに 1 つにまとめる', () => {
    const content = '- a: x\n- b: y';
    assert.deepEqual(listingChunks({ content }), [[UNSPLIT_SKILL, estimateTokens(content)]]);
    assert.deepEqual(listingChunks({ content, names: ['b', 'a'] }), [[UNSPLIT_SKILL, estimateTokens(content)]]);
    assert.deepEqual(listingChunks({ content: '' }), []);
  });

  it('一覧のキーは中身が同じなら同じ、違えば別', () => {
    assert.equal(listingSig({ a: 1, b: 2 }), listingSig({ b: 2, a: 1 }));
    assert.notEqual(listingSig({ a: 1 }), listingSig({ a: 2 }));
  });
});

describe('accumulateRecord: スキルの固定と変動', () => {
  const A = ['alpha', 'アルファのスキル'];
  const B = ['beta', 'ベータ'];
  const tokensOf = ([name, desc]) => estimateTokens(`- ${name}: ${desc}`);

  it('一覧を載せたリクエストごとに固定を数え、同じ応答の続きの行は 1 回にする', () => {
    const first = request(1);
    const sameReply = { ...first, message: { ...first.message, content: [{ type: 'text', text: '続き' }] } };
    const got = run([listing([A, B]), first, sameReply, request(2)]);
    assert.deepEqual(resident(got), { alpha: [tokensOf(A) * 2, 2], beta: [tokensOf(B) * 2, 2] });
  });

  it('差分の一覧は足し、送り直された一覧は同じ名前を置き換える（二重に数えない）', () => {
    const C = ['gamma', 'ガンマ'];
    const got = run([listing([A]), request(1), listing([C], { initial: false }), listing([A]), request(2)]);
    assert.deepEqual(resident(got), { alpha: [tokensOf(A) * 2, 2], gamma: [tokensOf(C), 1] });
  });

  it('分けられない一覧は 1 つにまとめ、差分はそこへ足す', () => {
    const got = run([listing([A], { names: false }), listing([B], { names: false, initial: false }), request(1)]);
    assert.deepEqual(resident(got), {
      [UNSPLIT_SKILL]: [estimateTokens(`- ${A[0]}: ${A[1]}`) + estimateTokens(`- ${B[0]}: ${B[1]}`), 1],
    });
  });

  it('呼んだスキルの本文は、その後のリクエストに毎回載る分を変動として足す', () => {
    const text = '手順'.repeat(10);
    const got = run([listing([A]), request(1), body(2, 'alpha', text), request(3), request(4)]);
    const tokens = estimateTokens(`Base directory for this skill: /s/alpha\n\n${text}`);
    assert.deepEqual(got.day.exec, { alpha: [tokens * 2, 2] });
  });

  it('圧縮で一覧と本文を外し、送り直された一覧と入れ直された本文から数え直す', () => {
    const got = run([
      listing([A, B]),
      body(1, 'alpha', 'ほんぶん'),
      request(2),
      compact(3),
      request(4),
      listing([A], { initial: true }),
      {
        type: 'attachment',
        timestamp: at(5),
        attachment: { type: 'invoked_skills', skills: [{ name: 'alpha', content: '入れ直した本文' }] },
      },
      request(6),
    ]);
    // 圧縮直後の 4 分のリクエストには何も載っていない
    assert.deepEqual(resident(got), { alpha: [tokensOf(A) * 2, 2], beta: [tokensOf(B), 1] });
    const before = estimateTokens('Base directory for this skill: /s/alpha\n\nほんぶん');
    assert.deepEqual(got.day.exec, { alpha: [before + estimateTokens('入れ直した本文'), 2] });
  });

  it('/branch で複製された行は会話の中身として追うが、リクエストは数えない', () => {
    const forked = (record) => ({ ...record, forkedFrom: { sessionId: 'parent' } });
    const got = run([forked(listing([A])), forked(body(1, 'alpha', 'x')), forked(request(2)), request(3)]);
    assert.deepEqual(resident(got), { alpha: [tokensOf(A), 1] });
    assert.equal(got.day.exec.alpha[1], 1);
  });

  it('prototype の名前のスキルは本文として持たない', () => {
    const got = run([body(1, '__proto__', 'x'), request(2)]);
    assert.equal(got.day, undefined);
    assert.deepEqual(Object.keys(got.entry.skillCtx.bodies), []);
  });
});

describe('getAnalytics: スキルのコスパ', () => {
  it('セッション × 日に一覧の送信と変動を出し、一覧の中身は skillListings にまとめてキャッシュに残す', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-skill-cost-'));
    const dir = join(root, 'projects');
    const project = join(dir, '-home-me-app');
    await mkdir(join(project, 'sess-1', 'subagents'), { recursive: true });
    const cacheFile = join(root, 'cache.json');
    const lines = [
      ['alpha', 'アルファ'],
      ['beta', 'ベータ'],
    ];
    await writeFile(
      join(project, 'sess-1.jsonl'),
      jsonl([
        { type: 'user', timestamp: at(0), cwd: '/home/me/app', message: { role: 'user', content: '直して' } },
        listing(lines),
        request(1),
        body(2, 'alpha', '本文'),
        request(3),
      ]),
    );
    // サブエージェントは自分の一覧を持つ
    await writeFile(join(project, 'sess-1', 'subagents', 'agent-a.jsonl'), jsonl([listing(lines), request(4)]));
    const options = { dir, cacheFile, activityCacheFile: join(root, 'activity.json'), now: BASE + 60 * MIN };
    const data = await getAnalytics(options);
    const day = data.sessions.find((s) => s.sessionId === 'sess-1').days[DAY];
    const [sig] = Object.keys(day.skillListing);
    assert.equal(day.skillListing[sig], 3);
    assert.deepEqual(Object.keys(data.skillListings[sig]).sort(), ['alpha', 'beta']);
    assert.equal(day.skillExec.alpha[1], 1);

    const cache = JSON.parse(await readFile(cacheFile, 'utf-8'));
    assert.deepEqual(Object.keys(cache.listings), [sig]);
    // キャッシュから読んでも同じ
    const again = await getAnalytics(options);
    assert.deepEqual(again.skillListings, data.skillListings);
  });
});
