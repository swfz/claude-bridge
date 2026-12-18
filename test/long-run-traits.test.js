import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  MIN_SESSIONS,
  compareTraits,
  differenceScore,
  scatterPoints,
  splitLongRun,
  traitSessions,
} from '../client/src/utils/longRunTraits.js';

const MIN = 60_000;
const DAY = '2026-11-18';
const PERIOD = { from: '2026-11-16', to: '2026-11-22' };
const ALL = { launch: 'all', project: '' };

const day = (overrides = {}) => ({
  stretches: [MIN],
  activeMs: MIN,
  models: {},
  skills: {},
  tools: [0, 0, 0, 0, 0, 0],
  context: [0, 0],
  compactions: 0,
  advisorCalls: 0,
  agents: [0, 0],
  ...overrides,
});
const session = (sessionId, days, extra = {}) => ({
  sessionId,
  projectDir: '-home-me-app',
  cwd: '/home/me/app',
  headless: false,
  title: sessionId,
  firstPrompt: [10, false],
  days,
  ...extra,
});

describe('traitSessions', () => {
  it('期間内の日を足し、最長の連続稼働の長い順に並べる', () => {
    const rows = traitSessions(
      [
        session('a', {
          [DAY]: day({
            stretches: [2 * MIN, 9 * MIN],
            activeMs: 11 * MIN,
            context: [300, 3],
            compactions: 1,
            advisorCalls: 2,
            agents: [3, 1],
            tools: [1, 2, 3, 4, 5, 6],
            skills: { deliver: [1, 0] },
            models: { 'claude-opus-5-5': 10, 'claude-sonnet-5-5': 5, 'claude-opus-5-5|advisor': 99 },
          }),
          '2026-11-01': day({ stretches: [60 * MIN] }),
        }),
        session('b', { [DAY]: day({ stretches: [20 * MIN] }) }, { firstPrompt: null }),
      ],
      { period: PERIOD, slice: ALL },
    );
    assert.deepEqual(
      rows.map((row) => row.sessionId),
      ['b', 'a'],
    );
    const a = rows[1];
    assert.deepEqual(
      [a.maxStretch, a.turns, a.activeMs, a.context, a.compactions, a.advisorCalls, a.agents, a.background],
      [9 * MIN, 2, 11 * MIN, 100, 1, 2, 3, 1],
    );
    assert.deepEqual(
      [a.model, a.skills, a.project, a.firstLength, a.firstChecklist],
      ['opus 5.5', ['deliver'], 'app', 10, false],
    );
    assert.deepEqual([rows[0].context, rows[0].firstLength, rows[0].firstChecklist], [null, null, null]);
  });

  it('起動のしかたの絞り込みに従う（「すべて」では claude -p も含める）', () => {
    const sessions = [session('a', { [DAY]: day() }), session('p', { [DAY]: day() }, { headless: true })];
    const ids = (launch) =>
      traitSessions(sessions, { period: PERIOD, slice: { launch, project: '' } }).map((row) => row.sessionId);
    assert.deepEqual(ids('all'), ['a', 'p']);
    assert.deepEqual(ids('interactive'), ['a']);
    assert.deepEqual(ids('headless'), ['p']);
  });

  it('古いキャッシュ（特徴の値が無いセル）でも落ちない', () => {
    const [row] = traitSessions(
      [session('a', { [DAY]: { stretches: [MIN], activeMs: MIN, models: {}, skills: {} } })],
      {
        period: PERIOD,
        slice: ALL,
      },
    );
    assert.deepEqual([row.context, row.agents, row.tools], [null, 0, [0, 0, 0, 0, 0, 0]]);
  });

  it('期間に指示が無いセッションは出さない', () => {
    assert.deepEqual(traitSessions([session('a', { '2026-11-01': day() })], { period: PERIOD, slice: ALL }), []);
    assert.deepEqual(traitSessions(null, { period: PERIOD, slice: ALL }), []);
  });
});

// 長いもの（上位）ほど手順を書き、サブエージェントをバックグラウンドで動かしているデータ
function sample(count = 10) {
  return Array.from({ length: count }, (_, i) => {
    const long = i < 2;
    return {
      sessionId: `s${i}`,
      maxStretch: (count - i) * MIN,
      turns: i + 1,
      activeMs: (count - i) * MIN,
      context: long ? 1000 : 500,
      compactions: 0,
      advisorCalls: long ? 2 : 0,
      agents: long ? 4 : 1,
      background: long ? 2 : 0,
      tools: long ? [5, 5, 0, 0, 0, 0] : [10, 0, 0, 0, 0, 0],
      skills: long ? ['deliver'] : i < 5 ? ['blog'] : [],
      model: 'opus 5.5',
      project: long ? 'app' : 'memo',
      firstLength: long ? 400 : 20,
      firstChecklist: long,
      projectDir: '-p',
      cwd: '/p',
      title: `t${i}`,
    };
  });
}

describe('splitLongRun', () => {
  it(`${MIN_SESSIONS} 件未満なら比べない`, () => {
    assert.equal(splitLongRun(sample(MIN_SESSIONS - 1)), null);
  });

  it('上位 20%（切り上げ）とそれ以外に分け、境目の長さを返す', () => {
    const split = splitLongRun(sample(11));
    assert.deepEqual([split.top.length, split.rest.length, split.thresholdMs], [3, 8, 9 * MIN]);
  });
});

describe('compareTraits', () => {
  it('差の大きい順に並べる。同じ差なら名前順', () => {
    const rows = compareTraits(splitLongRun(sample()));
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
    assert.deepEqual([byKey.firstChecklist.top, byKey.firstChecklist.rest, byKey.firstChecklist.score], [1, 0, 1]);
    assert.deepEqual([byKey.background.top, byKey.background.rest], [0.5, 0]);
    assert.deepEqual([byKey['tool-1'].top, byKey['tool-1'].rest], [0.5, 0]);
    assert.deepEqual([byKey.context.top, byKey.context.rest, byKey.context.score], [1000, 500, 0.5]);
    assert.equal(byKey.compactions.score, 0);
    for (let i = 1; i < rows.length; i++) {
      const [prev, row] = [rows[i - 1], rows[i]];
      assert.ok(prev.score > row.score || (prev.score === row.score && prev.label.localeCompare(row.label) <= 0));
    }
    assert.equal(rows[0].score, 1);
  });

  it('スキル・モデル・プロジェクトは 3 件以上のセッションに出たものだけ、割合で比べる', () => {
    const rows = compareTraits(splitLongRun(sample()));
    const labels = rows.map((row) => row.label);
    // deliver は 2 件にしか出ないので外す
    assert.ok(!labels.includes('スキル: deliver'));
    const blog = rows.find((row) => row.label === 'スキル: blog');
    assert.deepEqual([blog.top, blog.rest], [0, 3 / 8]);
    assert.ok(labels.includes('プロジェクト: memo'));
    const model = rows.find((row) => row.label === 'モデル: opus 5.5');
    assert.deepEqual([model.top, model.rest, model.score], [1, 1, 0]);
  });

  it('値が無い群（サブエージェントを使っていない）は差 0 で下に回す', () => {
    const rows = sample().map((row) => ({ ...row, agents: 0, background: 0 }));
    const background = compareTraits(splitLongRun(rows)).find((row) => row.key === 'background');
    assert.deepEqual([background.top, background.rest, background.score], [null, null, 0]);
  });
});

describe('differenceScore', () => {
  it('割合は差、量は大きい方との比', () => {
    assert.equal(differenceScore('share', 0.75, 0.25), 0.5);
    assert.equal(differenceScore('count', 4, 1), 0.75);
    assert.equal(differenceScore('count', 0, 0), 0);
    assert.equal(differenceScore('tokens', null, 3), 0);
  });
});

describe('scatterPoints', () => {
  it('コンテキストの記録があるものだけ、上位かどうかを付けて返す', () => {
    const rows = sample(3);
    rows[2].context = null;
    const points = scatterPoints(rows, new Set(['s0']));
    assert.deepEqual(
      points.map((p) => [p.sessionId, p.top, p.turns, p.context]),
      [
        ['s0', true, 1, 1000],
        ['s1', false, 2, 1000],
      ],
    );
  });
});
