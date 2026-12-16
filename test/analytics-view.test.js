import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildWeekRows,
  dateKey,
  formatShare,
  formatStretch,
  longTurnsOf,
  mergeWeeks,
  modelRows,
  matchesSlice,
  approvalRows,
  approvalSummary,
  projectBusy,
  projectOptions,
  skillRows,
  summarizeWeeks,
  weekHeatLevel,
} from '../client/src/utils/analytics.js';
import { openSessionTarget } from '../client/src/utils/openSession.js';

const NOW = new Date(2026, 10, 18, 12).getTime();
const MONDAY = new Date(2026, 10, 16).getTime();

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

describe('使い方の絞り込み', () => {
  const cell = (extra) => ({
    stretches: [],
    commits: 0,
    prs: 0,
    activeMs: 0,
    models: {},
    approvals: [],
    skills: {},
    ...extra,
  });
  const W = '2026-11-16';
  const min = 60000;
  const analytics = {
    weeks: ['2026-11-09', W],
    sessions: [
      {
        sessionId: 'a',
        cwd: '/w/app',
        headless: false,
        weeks: {
          [W]: cell({
            stretches: [min / 2, 15 * min, 70 * min],
            commits: 2,
            prs: 1,
            activeMs: 5,
            models: { m: 10, 'adv|advisor': 3 },
            approvals: [['merge', min]],
            skills: { deliver: [2, 1] },
          }),
        },
      },
      {
        sessionId: 'b',
        cwd: '/w/app/.claude/worktrees/x',
        headless: true,
        weeks: {
          [W]: cell({
            stretches: [20 * min],
            activeMs: 7,
            models: { m: 1 },
            approvals: [['proceed', null]],
            skills: { deliver: [0, 4] },
          }),
        },
      },
      {
        sessionId: 'c',
        cwd: '/w/other',
        headless: false,
        weeks: { [W]: cell({ stretches: [3 * min], activeMs: 30 }) },
      },
    ],
  };
  const last = (launch, project = '') => summarizeWeeks(analytics, { launch, project }).at(-1);

  it('すべては稼働とトークンに claude -p を含み、連続稼働には混ぜない', () => {
    assert.deepEqual(last('all'), {
      from: W,
      turns: 4,
      longTurns: 2,
      medianMs: 9 * min,
      buckets: [1, 1, 0, 1, 1],
      headlessTurns: 1,
      commits: 2,
      prs: 1,
      activeMs: 42,
      tokens: 11,
      models: { m: 11, 'adv|advisor': 3 },
      approvals: 1,
      approvalList: [['merge', min]],
      skills: { deliver: [2, 5] },
    });
    assert.deepEqual(summarizeWeeks(null, { launch: 'all', project: '' }), []);
  });

  it('claude -p を選ぶとその分の連続稼働を数え、プロジェクトと組み合わせられる', () => {
    const headless = last('headless');
    assert.deepEqual([headless.turns, headless.longTurns, headless.activeMs], [1, 1, 7]);
    const app = last('interactive', 'app');
    assert.deepEqual([app.turns, app.activeMs, app.tokens], [3, 5, 10]);
    assert.equal(last('headless', 'other').activeMs, 0);
  });

  it('選択肢は稼働の多い順で、worktree は元のリポジトリにまとめる', () => {
    assert.deepEqual(projectOptions(analytics.sessions), ['other', 'app']);
    assert.deepEqual(projectOptions(undefined), []);
  });

  it('カレンダーのセッションにも同じ条件を当てる', () => {
    assert.equal(matchesSlice({ cwd: '/w/app' }, { launch: 'interactive', project: 'app' }), true);
    assert.equal(matchesSlice({ cwd: '/w/app' }, { launch: 'headless', project: '' }), false);
  });

  it('絞り込み中の稼働とトークンは、ヒートマップではなく内訳の合計を使う', () => {
    const heatmapDays = [{ date: W, activeMs: 99, tokens: 99, messages: 1 }];
    const rows = (sliced) =>
      buildWeekRows({ heatmapDays, weeks: [last('headless')], sliced, now: NOW, count: 2 }).map((r) => r.activeMs);
    assert.deepEqual(rows(false), [null, 99]);
    assert.deepEqual(rows(true), [null, 7]);
  });

  it('長い指示は、すべてでは対話だけ、claude -p ではその分だけ出す', () => {
    const turns = [
      { sessionId: 'a', cwd: '/w/app', headless: false, startMs: MONDAY },
      { sessionId: 'b', cwd: '/w/app', headless: true, startMs: MONDAY },
    ];
    const ids = (launch, project = '') => longTurnsOf(turns, MONDAY, { launch, project }).map((t) => t.sessionId);
    assert.deepEqual([ids('all'), ids('headless'), ids('all', 'other')], [['a'], ['b'], []]);
  });
});

describe('承認だけの返事とスキル', () => {
  it('承認を種類ごとに数え、待ち時間の分からないものは時間に入れない', () => {
    const list = [
      ['merge', 60000],
      ['merge', 40 * 60000],
      ['proceed', null],
    ];
    assert.deepEqual(
      approvalRows(list).map((r) => [r.label, r.value]),
      [
        ['マージ', 2],
        ['コミット・PR', 0],
        ['着手・続行', 1],
      ],
    );
    assert.equal(approvalSummary(list, 30), '指示の 10.0% · 返すまで中央値 21分 · 30 分以上 1 件');
    assert.equal(approvalSummary([['proceed', null]], 4), '指示の 25.0%');
    assert.deepEqual([approvalRows([]), approvalSummary(null, 0)], [[], '']);
  });

  it('スキルは多い順で全件を返す', () => {
    const rows = skillRows({ a: [1, 0], b: [2, 3], c: [0, 2], d: [1, 1] });
    assert.deepEqual(
      rows.map((r) => [r.label, r.human, r.value]),
      [
        ['b', 2, 5],
        ['c', 0, 2],
        ['d', 1, 2],
        ['a', 1, 1],
      ],
    );
    assert.match(rows[0].title, /自分で呼んだ 2 回・Claude が呼んだ 3 回/);
    assert.deepEqual(skillRows(undefined), []);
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

describe('projectBusy / mergeWeeks', () => {
  const slice = { launch: 'all', project: '' };
  const session = (name, weeks, headless = false) => ({
    cwd: `/home/me/${name}`,
    headless,
    weeks: Object.fromEntries(Object.entries(weeks).map(([week, activeMs]) => [week, { activeMs }])),
  });
  const sessions = [
    session('a', { '2026-11-16': 1, '2026-11-09': 10 }),
    session('b', { '2026-11-16': 3 }),
    session('a', { '2026-11-16': 4 }, true),
    session('z', { '2026-11-16': 0 }),
    session('old', { '2026-01-05': 9 }),
  ];
  const rows = (options) =>
    projectBusy(sessions, { slice, colorOf: (cwd) => (cwd.endsWith('b') ? 'red' : null), ...options }).map((i) => [
      i.label,
      i.value,
      i.color,
    ]);

  it('週を渡すとその週だけ、省くと全期間をプロジェクトごとに足す', () => {
    assert.deepEqual(rows({ week: '2026-11-16' }), [
      ['a', 5, null],
      ['b', 3, 'red'],
    ]);
    assert.deepEqual(rows({}), [
      ['a', 15, null],
      ['old', 9, null],
      ['b', 3, 'red'],
    ]);
    assert.deepEqual(rows({ slice: { launch: 'headless', project: '' } }), [['a', 4, null]]);
    assert.deepEqual(projectBusy(undefined, { slice }), []);
  });

  it('週ごとの集計を 1 つに足し、元の週は変えない', () => {
    const week = (turns, skills, models) => ({
      turns,
      buckets: [turns, 0, 0, 0, 0],
      models,
      approvalList: [['merge', null]],
      skills,
    });
    const weeks = [week(1, { x: [1, 0] }, { m: 1 }), week(2, { x: [0, 2], y: [1, 1] }, { m: 2 })];
    const total = mergeWeeks(weeks);
    assert.deepEqual([total.turns, total.buckets[0], total.approvalList.length], [3, 3, 2]);
    assert.deepEqual([total.models, total.skills], [{ m: 3 }, { x: [1, 2], y: [1, 1] }]);
    assert.deepEqual(weeks[0].skills, { x: [1, 0] });
    assert.equal(mergeWeeks([]).turns, 0);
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
    assert.deepEqual(longTurnsOf(turns, MONDAY, { launch: 'all', project: '' }), [turns[1]]);
  });

  it('全期間は長い順で、元の配列を並べ替えない', () => {
    const turns = [
      { startMs: 3, activeMs: 1 },
      { startMs: 2, activeMs: 9 },
      { startMs: 1, activeMs: 99, headless: true },
    ];
    const sorted = longTurnsOf(turns, null, { launch: 'all', project: '' });
    assert.deepEqual(sorted, [turns[1], turns[0]]);
    assert.equal(turns[0].startMs, 3);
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
