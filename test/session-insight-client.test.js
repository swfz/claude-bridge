import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  TIMELINE_GAP_MS,
  agentTokenTotal,
  agentToolSummary,
  agentTypeSeries,
  breakdownSeries,
  launchModeLabel,
  nestDepth,
  breakdownTitle,
  formatClock,
  formatSpan,
  timelineBar,
  timelineScale,
  trendPoints,
} from '../client/src/utils/sessionInsight.js';

const MIN = 60000;
const T = new Date(2026, 11, 1, 10, 0).getTime();
const round = (n) => Math.round(n * 1000) / 1000;

describe('timelineScale', () => {
  it('動いていない長い間を詰め、動いた区間は時間の比で並べる', () => {
    const agents = [
      { startMs: T, endMs: T + 10 * MIN },
      { startMs: T + 5 * MIN, endMs: T + 20 * MIN },
      // 1 日空いてから
      { startMs: T + 24 * 60 * MIN, endMs: T + 24 * 60 * MIN + 20 * MIN },
      { startMs: null, endMs: null },
    ];
    const scale = timelineScale(agents);
    assert.equal(scale.breaks.length, 1);
    // 動いた時間は 20 分 + 20 分で、詰めた間が 3%
    assert.equal(scale.toPct(T), 0);
    assert.equal(round(scale.toPct(T + 20 * MIN)), 48.5);
    assert.equal(round(scale.breaks[0].pct), 50);
    assert.equal(round(scale.toPct(T + 24 * 60 * MIN)), 51.5);
    assert.equal(scale.toPct(T + 99 * 60 * MIN), 100);
    const bar = timelineBar(agents[2], scale);
    assert.deepEqual([round(bar.left), round(bar.width)], [51.5, 48.5]);
    assert.equal(timelineBar(agents[3], scale), null);
    assert.equal(timelineScale([{ startMs: null }]), null);
  });

  it('間が上限以内ならつなげ、時刻が 1 点だけでも位置を返す', () => {
    const near = timelineScale([
      { startMs: T, endMs: T + MIN },
      { startMs: T + MIN + TIMELINE_GAP_MS, endMs: T + 2 * MIN + TIMELINE_GAP_MS },
    ]);
    assert.equal(near.breaks.length, 0);
    const point = timelineScale([{ startMs: T, endMs: T }]);
    assert.equal(point.toPct(T), 50);
    assert.deepEqual(timelineBar({ startMs: T }, point), { left: 50, width: 0 });
  });
});

describe('formatSpan / formatClock', () => {
  it('経過時間と時刻を短く書く', () => {
    assert.deepEqual(
      [
        formatSpan(45_000),
        formatSpan(12 * MIN),
        formatSpan(65 * MIN),
        formatSpan(120 * MIN),
        formatSpan(null),
        formatSpan(-1),
      ],
      ['45秒', '12分', '1時間5分', '2時間', '—', '—'],
    );
    assert.equal(formatClock(T + 5 * MIN, T), '10:05');
    assert.equal(formatClock(T + 24 * 60 * MIN, T), '12/2 10:00');
    assert.equal(formatClock(T), '12/1 10:00');
    assert.equal(formatClock(null), '—');
  });
});

describe('trendPoints', () => {
  it('時刻を横、窓に対する割合を縦（上が 100%）にする', () => {
    assert.equal(
      trendPoints(
        [
          [0, 0, 100],
          [10, 50, 100],
          [20, 200, 100],
        ],
        200,
        100,
      ),
      '0.0,100.0 100.0,50.0 200.0,0.0',
    );
    assert.equal(trendPoints([[5, 25, 100]], 200, 100), '200.0,75.0');
    assert.equal(trendPoints([], 200, 100), '');
  });
});

describe('breakdownTitle', () => {
  it('分類の説明を返す', () => {
    assert.match(breakdownTitle('固定部分'), /最初の応答/);
    assert.equal(breakdownTitle('MCP: slack'), 'MCP サーバー slack のツールの結果');
    assert.equal(breakdownTitle('ツールの結果: Read'), 'Read の結果');
  });
});

describe('サブエージェントの表の整形', () => {
  it('トークンの合計・ツールの回数と内訳・フォアグラウンド/バックグラウンド・入れ子の深さ', () => {
    assert.equal(agentTokenTotal({ input: 1, cacheRead: 2, cacheCreation: 3, output: 4 }), 10);
    assert.equal(agentTokenTotal(undefined), 0);
    const many = Array.from({ length: 12 }, (_, i) => [`T${i}`, 12 - i]);
    const summary = agentToolSummary(many, 2);
    assert.equal(summary.total, 78);
    assert.match(summary.title, /^T0 12\n/);
    assert.match(summary.title, /ほか 2 種類\n失敗 2$/);
    assert.deepEqual(agentToolSummary(undefined), { total: 0, title: '' });
    assert.deepEqual(
      [launchModeLabel(true), launchModeLabel(false), launchModeLabel(null)],
      ['バックグラウンド', 'フォアグラウンド', '—'],
    );
    const byId = new Map([
      ['a', { agentId: 'a', parentAgentId: null }],
      ['b', { agentId: 'b', parentAgentId: 'a' }],
      ['c', { agentId: 'c', parentAgentId: 'b' }],
      ['x', { agentId: 'x', parentAgentId: 'y' }],
      ['y', { agentId: 'y', parentAgentId: 'x' }],
    ]);
    assert.deepEqual(
      ['a', 'b', 'c', 'x'].map((id) => nestDepth(byId.get(id), byId)),
      [0, 1, 2, 2],
    );
    assert.equal(nestDepth({ parentAgentId: 'missing' }, byId), 0);
  });
});

describe('系列色の割り当て', () => {
  it('種別は出てきた順に 1〜5 を割り当て、6 種類目から巡回する', () => {
    const agents = ['a', 'b', 'a', 'c', 'd', 'e', 'f', undefined].map((agentType) => ({ agentType }));
    assert.deepEqual(
      [...agentTypeSeries(agents)],
      [
        ['a', 1],
        ['b', 2],
        ['c', 3],
        ['d', 4],
        ['e', 5],
        ['f', 1],
        ['agent', 2],
      ],
    );
    assert.equal(agentTypeSeries(undefined).size, 0);
  });

  it('内訳は性質の近いものを同じ色にし、中身でないものは中立色', () => {
    assert.deepEqual(
      [
        'Claude の応答',
        'ツールの結果: Read',
        'ツールの結果（不明）',
        '人の指示',
        'スキル・通知など',
        'MCP: slack',
        'サブエージェントの報告',
        '固定部分',
        '添付・リマインダー',
        '圧縮の要約',
        'その他（推定できない分）',
      ].map(breakdownSeries),
      [1, 2, 2, 3, 3, 4, 5, 0, 0, 0, 0],
    );
  });
});
