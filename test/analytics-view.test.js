import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildWeekRows,
  dateKey,
  formatShare,
  formatStretch,
  longTurnsOf,
  modelRows,
  projectBusy,
  weekHeatLevel,
} from '../client/src/utils/analytics.js';
import { openSessionTarget } from '../client/src/utils/openSession.js';

const NOW = new Date(2026, 10, 18, 12).getTime();
const MONDAY = new Date(2026, 10, 16).getTime();
const SLOT = 600000;

describe('buildWeekRows', () => {
  it('未取得でも 12 週分の枠を返し、値は null にする', () => {
    const rows = buildWeekRows({ now: NOW });
    assert.equal(rows.length, 12);
    assert.equal(rows.at(-1).key, '2026-11-16');
    assert.equal(rows.at(-1).activeMs, null);
    assert.equal(rows.at(-1).longShare, null);
  });

  it('途中から始まる週もその週の月曜に揃え、割合を出す', () => {
    const day = (date, activeMs) => ({ date, activeMs, tokens: 1, messages: 1 });
    const rows = buildWeekRows({
      heatmapDays: [day('2026-11-13', 5), day('2026-11-16', 1), day('2026-11-17', 2)],
      weeks: [
        { from: '2026-11-09', turns: 0, longTurns: 0 },
        { from: '2026-11-16', turns: 8, longTurns: 2, medianMs: 3 },
      ],
      now: NOW,
      count: 2,
    });
    assert.deepEqual(
      rows.map((r) => [r.activeMs, r.longShare]),
      [
        [5, null],
        [3, 0.25],
      ],
    );
  });
});

describe('整形', () => {
  it('割合と連続稼働時間', () => {
    assert.equal(formatShare(null), '—');
    assert.equal(formatShare(0.035), '3.5%');
    assert.equal(formatStretch(null), '—');
    assert.equal(formatStretch(30000), '0.5分');
    assert.equal(formatStretch(36 * 60000), '36分');
    assert.equal(formatStretch(60 * 60000), '1時間');
    assert.equal(formatStretch(108 * 60000), '1時間48分');
    assert.equal(dateKey(MONDAY), '2026-11-16');
  });
});

describe('projectBusy', () => {
  const session = (name, ms, at = MONDAY) => ({
    sessionId: name,
    cwd: `/home/me/${name}`,
    slots: [[at / SLOT, 1, 1, 0, 0, ms]],
  });

  it('週の外と 0 を除いて多い順に並べ、溢れた分をまとめる', () => {
    const sessions = [
      session('a', 1),
      session('b', 3),
      session('a', 4),
      session('c', 2),
      session('z', 0),
      session('old', 9, MONDAY - SLOT),
    ];
    const options = { weekStartMs: MONDAY, slotMs: SLOT, colorOf: (cwd) => (cwd.endsWith('b') ? 'red' : null) };
    const all = projectBusy(sessions, options);
    assert.deepEqual(
      all.map((i) => [i.label, i.value, i.color]),
      [
        ['a', 5, null],
        ['b', 3, 'red'],
        ['c', 2, null],
      ],
    );
    const folded = projectBusy(sessions, { ...options, limit: 2 });
    assert.deepEqual(
      folded.map((i) => [i.label, i.value]),
      [
        ['a', 5],
        ['その他 2 件', 5],
      ],
    );
  });
});

describe('modelRows / longTurnsOf', () => {
  it('多い順に並べ、advisor は別の行にする', () => {
    const rows = modelRows({ 'claude-opus-5-5': 1, 'claude-opus-5-5|advisor': 2 });
    assert.deepEqual(
      rows.map((r) => r.label),
      ['opus 5.5（advisor）', 'opus 5.5'],
    );
    assert.deepEqual(modelRows(null), []);
  });

  it('その週に始まったものだけ返す', () => {
    const turns = [{ startMs: MONDAY - 1 }, { startMs: MONDAY }, { startMs: MONDAY + 7 * 86400000 }];
    assert.deepEqual(longTurnsOf(turns, MONDAY), [turns[1]]);
  });
});

describe('weekHeatLevel', () => {
  it('最大の週に対する割合を 4 等分し、0・未取得・最大が 0 のときは 0 にする', () => {
    assert.deepEqual(
      [0, 1, 25, 26, 50, 75, 76, 100].map((v) => weekHeatLevel(v, 100)),
      [0, 1, 1, 2, 2, 3, 4, 4],
    );
    assert.deepEqual([weekHeatLevel(null, 100), weekHeatLevel(undefined, 100), weekHeatLevel(0, 0)], [0, 0, 0]);
  });
});

describe('openSessionTarget', () => {
  const open = (sessions, runningSessions) => {
    const calls = [];
    const log = (name) => (arg) => calls.push([name, arg]);
    openSessionTarget(
      { sessionId: 's', title: 't', cwd: '/c', projectDir: 'p' },
      {
        sessions,
        runningSessions,
        onSelectTab: log('tab'),
        onAttachTmux: log('tmux'),
        onOpenReadonly: log('readonly'),
      },
    );
    return calls;
  };

  it('開いているタブ → tmux ペイン → 閲覧の順で開く', () => {
    const running = [{ sessionId: 's', paneId: '%1' }];
    assert.deepEqual(open([{ id: 1, alive: true, claudeSessionId: 's' }], running), [['tab', 1]]);
    const [[kind, arg]] = open([{ id: 1, alive: false, claudeSessionId: 's' }], running);
    assert.deepEqual([kind, arg.paneId, arg.name, arg.claudeSessionId], ['tmux', '%1', 't', 's']);
    assert.deepEqual(open([], [{ sessionId: 's' }]), [
      ['readonly', { claudeSessionId: 's', name: 't', cwd: '/c', projectDir: 'p' }],
    ]);
  });
});
