import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  skillCostRows,
  skillWeightRows,
  skillNameResolver,
  sortSkillCostRows,
  PERIOD_PRESETS,
  approvalRows,
  approvalSummary,
  buildWeekRows,
  dateKey,
  formatShare,
  formatStretch,
  keyMs,
  longTurnsOf,
  matchesSlice,
  modelRows,
  periodDays,
  presetPeriod,
  projectBusy,
  sumBusyParts,
  projectOptions,
  shiftPeriod,
  percentile,
  skillRows,
  summarizePeriod,
  summarizeRuns,
  weekHeatLevel,
  mainToolFamily,
  mcpRows,
  phaseOfTools,
  sessionRows,
  splitMcpName,
} from '../client/src/utils/analytics.js';
import { openSessionTarget } from '../client/src/utils/openSession.js';

const NOW = new Date(2026, 10, 18, 12).getTime();
const MONDAY = new Date(2026, 10, 16).getTime();

const WEEK = { from: '2026-11-16', to: '2026-11-22' };
const ALL = { from: null, to: '2026-11-22' };

describe('期間', () => {
  it('プリセットは今週までの月曜始まりの週で、全期間は始まりを持たない', () => {
    assert.deepEqual(
      PERIOD_PRESETS.map((preset) => presetPeriod(preset, NOW)),
      [WEEK, { from: '2026-10-26', to: WEEK.to }, { from: '2026-08-31', to: WEEK.to }, ALL],
    );
  });

  it('同じ長さだけ前後にずらし、全期間はずらせない', () => {
    assert.deepEqual(shiftPeriod(WEEK, -1), { from: '2026-11-09', to: '2026-11-15' });
    assert.deepEqual(shiftPeriod({ from: '2026-02-27', to: '2026-03-01' }, 1), {
      from: '2026-03-02',
      to: '2026-03-04',
    });
    assert.equal(shiftPeriod(ALL, -1), null);
    assert.deepEqual([periodDays(WEEK), periodDays({ from: WEEK.to, to: WEEK.to }), periodDays(ALL)], [7, 1, Infinity]);
    assert.equal(keyMs(WEEK.from), MONDAY);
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
    sessions: [
      {
        sessionId: 'a',
        cwd: '/w/app',
        headless: false,
        days: {
          [W]: cell({
            stretches: [min / 2, 15 * min, 70 * min],
            commits: 2,
            prs: 1,
            activeMs: 5,
            models: { m: 10, 'adv|advisor': 3 },
            approvals: [['merge', min]],
            skills: { deliver: [2, 1] },
            // [連続稼働, 終わり方]: 許可・done・承認だけの返事
            runs: [
              [min / 2, 0],
              [20 * min, 4],
              [4 * min, 2],
            ],
          }),
        },
      },
      {
        sessionId: 'b',
        cwd: '/w/app/.claude/worktrees/x',
        headless: true,
        days: {
          [W]: cell({
            stretches: [20 * min],
            activeMs: 7,
            models: { m: 1 },
            approvals: [['proceed', null]],
            skills: { deliver: [0, 4] },
            runs: [[60 * min, 3]],
          }),
        },
      },
      {
        sessionId: 'c',
        cwd: '/w/other',
        headless: false,
        days: { [W]: cell({ stretches: [3 * min], activeMs: 30 }) },
      },
    ],
  };
  const last = (launch, project = '') => summarizePeriod(analytics.sessions, { launch, project }, WEEK);

  it('すべては稼働とトークンに claude -p を含み、連続稼働には混ぜない', () => {
    assert.deepEqual(last('all'), {
      turns: 4,
      longTurns: 2,
      longShare: 0.5,
      medianMs: 9 * min,
      p90Ms: 70 * min,
      buckets: [1, 1, 0, 1, 1],
      // 区間も claude -p を混ぜない
      runs: 3,
      runBuckets: [1, 1, 0, 1],
      interventions: [1, 0, 1, 0],
      interventionCount: 2,
      doneRuns: 1,
      runShare: 20 / 24.5,
      headlessTurns: 1,
      commits: 2,
      prs: 1,
      activeMs: 42,
      tokens: 11,
      models: { m: 11, 'adv|advisor': 3 },
      approvals: 1,
      approvalList: [['merge', min]],
      skills: { deliver: [2, 5] },
      mcp: {},
      skillCosts: [],
      skillListing: {},
      skillExec: {},
      skillSessions: { deliver: 2 },
    });
    assert.equal(summarizePeriod(undefined, { launch: 'all', project: '' }, WEEK), null);
  });

  it('claude -p を選ぶとその分の連続稼働を数え、プロジェクトと組み合わせられる', () => {
    const headless = last('headless');
    assert.deepEqual([headless.turns, headless.longTurns, headless.activeMs], [1, 1, 7]);
    assert.deepEqual([headless.interventions, headless.runShare], [[0, 0, 0, 1], 1]);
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

  it('期間は両端を含み、外の日は足さない', () => {
    const activeMs = (from, to) =>
      summarizePeriod(analytics.sessions, { launch: 'all', project: '' }, { from, to }).activeMs;
    assert.deepEqual(
      [activeMs(W, W), activeMs(null, W), activeMs('2026-11-17', WEEK.to), activeMs(null, '2026-11-15')],
      [42, 42, 0, 0],
    );
    const empty = summarizePeriod([], { launch: 'all', project: '' }, WEEK);
    assert.deepEqual(
      [empty.turns, empty.longShare, empty.medianMs, empty.p90Ms, empty.runShare],
      [0, null, null, null, null],
    );
  });

  it('ヒートマップは未取得でも 12 週分の枠を返し、日の値を月曜始まりの週に入れる', () => {
    const slice = { launch: 'all', project: '' };
    const blank = buildWeekRows(undefined, slice, NOW);
    assert.deepEqual([blank.length, blank.at(-1).key, blank.at(-1).activeMs], [12, W, undefined]);
    const sessions = [{ cwd: '/w', days: { '2026-11-15': cell({ activeMs: 1 }), [WEEK.to]: cell({ activeMs: 2 }) } }];
    assert.deepEqual(
      buildWeekRows(sessions, slice, NOW)
        .slice(-2)
        .map((row) => row.activeMs),
      [1, 2],
    );
  });

  it('長い指示は、すべてでは対話だけ、claude -p ではその分だけ出す', () => {
    const turns = [
      { sessionId: 'a', cwd: '/w/app', headless: false, startMs: MONDAY },
      { sessionId: 'b', cwd: '/w/app', headless: true, startMs: MONDAY },
    ];
    const ids = (launch, project = '') => longTurnsOf(turns, WEEK, { launch, project }).map((t) => t.sessionId);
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

describe('projectBusy', () => {
  const slice = { launch: 'all', project: '' };
  const session = (name, days, headless = false) => ({
    cwd: `/home/me/${name}`,
    headless,
    days: Object.fromEntries(
      Object.entries(days).map(([date, activeMs]) => [date, { activeMs, subagentMs: 0, advisorMs: 0 }]),
    ),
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

  it('期間の分だけプロジェクトごとに足す', () => {
    assert.deepEqual(rows({ period: WEEK }), [
      ['a', 5, null],
      ['b', 3, 'red'],
    ]);
    assert.deepEqual(rows({ period: ALL }), [
      ['a', 15, null],
      ['old', 9, null],
      ['b', 3, 'red'],
    ]);
    assert.deepEqual(rows({ period: WEEK, slice: { launch: 'headless', project: '' } }), [['a', 4, null]]);
    assert.deepEqual(projectBusy(undefined, { slice, period: ALL }), []);
  });

  it('メイン・サブエージェント・advisor に分け、足すと AI 稼働になる', () => {
    const day = (activeMs, subagentMs, advisorMs) => ({ activeMs, subagentMs, advisorMs });
    const items = projectBusy(
      [
        { cwd: '/w/a', days: { '2026-11-16': day(10, 3, 2), '2026-11-17': day(5, 5, 0), '2026-11-09': day(99, 9, 9) } },
        { cwd: '/w/b', days: { '2026-11-16': day(4, 0, 1) } },
      ],
      { slice, period: WEEK },
    );
    assert.deepEqual(
      items.map((i) => [i.label, i.value, i.parts]),
      [
        ['a', 15, { main: 5, subagent: 8, advisor: 2 }],
        ['b', 4, { main: 3, subagent: 0, advisor: 1 }],
      ],
    );
    assert.deepEqual(sumBusyParts(items), { main: 8, subagent: 8, advisor: 3 });
    assert.deepEqual(sumBusyParts([]), { main: 0, subagent: 0, advisor: 0 });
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
    assert.deepEqual(longTurnsOf(turns, WEEK, { launch: 'all', project: '' }), [turns[1]]);
  });

  it('1 週間より長い期間は長い順で、元の配列を並べ替えない', () => {
    const turns = [
      { startMs: MONDAY + 2, activeMs: 1 },
      { startMs: MONDAY + 1, activeMs: 9 },
      { startMs: MONDAY, activeMs: 99, headless: true },
    ];
    const sorted = longTurnsOf(turns, ALL, { launch: 'all', project: '' });
    assert.deepEqual(sorted, [turns[1], turns[0]]);
    assert.equal(turns[0].startMs, MONDAY + 2);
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

describe('mcpRows', () => {
  it('サーバーごとにまとめ、ツール別の回数を title に出す', () => {
    const rows = mcpRows({
      mcp__claude_ai_Adways_BigQuery_MCP__execute_sql_readonly: 5,
      mcp__claude_ai_Adways_BigQuery_MCP__get_table_info: 2,
      mcp__plugin_slack_slack__slack_send_message: 7,
      mcp__datadog__search_datadog_logs: 1,
      mcp__claude_ai_Slack__slack_search: 3,
    });
    assert.deepEqual(
      rows.map((row) => [row.key, row.label, row.value]),
      [
        ['claude_ai_Adways_BigQuery_MCP', 'Adways_BigQuery_MCP', 7],
        ['plugin_slack_slack', 'slack（プラグイン）', 7],
        ['claude_ai_Slack', 'Slack（claude.ai）', 3],
        ['datadog', 'datadog', 1],
      ],
    );
    assert.equal(rows[0].title, 'claude_ai_Adways_BigQuery_MCP\nexecute_sql_readonly 5 回\nget_table_info 2 回');
    assert.deepEqual(mcpRows(undefined), []);
  });

  it('ツールが 10 種類を超えたら残りは種類の数だけ出す', () => {
    const calls = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`mcp__s__t${i}`, 20 - i]));
    assert.equal(mcpRows(calls)[0].title.split('\n').at(-1), 'ほか 2 種類');
  });

  it('ツール名の区切りが無い名前はサーバーだけにする', () => {
    assert.deepEqual(splitMcpName('mcp__odd'), ['odd', '']);
  });
});

describe('sessionRows', () => {
  const slice = { launch: 'all', project: '' };
  const day = (activeMs, subagentMs, advisorMs, tools) => ({ activeMs, subagentMs, advisorMs, tools });
  it('期間の分を足し、AI 稼働の多い順に、内訳と主な分類を付ける', () => {
    const rows = sessionRows(
      [
        {
          sessionId: 'a',
          projectDir: '-w-app',
          cwd: '/w/app',
          title: '直す',
          days: { '2026-11-16': day(10, 4, 1, [1, 3, 5, 0, 0, 0]), '2026-11-09': day(99, 0, 0, [9, 0, 0, 0, 0, 0]) },
        },
        { sessionId: 'b', projectDir: '-w-doc', cwd: '/w/doc', days: { '2026-11-17': day(20, 0, 0, undefined) } },
        {
          sessionId: 'c',
          projectDir: '-w-doc',
          cwd: '/w/doc',
          days: { '2026-11-17': day(0, 0, 0, [1, 0, 0, 0, 0, 0]) },
        },
      ],
      { slice, period: WEEK },
    );
    assert.deepEqual(
      rows.map((r) => [r.sessionId, r.title, r.project, r.value, r.parts, r.phase, r.mainTool]),
      [
        ['b', '', 'doc', 20, { main: 20, subagent: 0, advisor: 0 }, '対話', ''],
        ['a', '直す', 'app', 10, { main: 5, subagent: 4, advisor: 1 }, '実装', 'Bash'],
      ],
    );
    assert.deepEqual(sessionRows(undefined, { slice, period: WEEK }), []);
  });

  it('調査 / 実装 / 対話と、一番多いツールの種類', () => {
    assert.deepEqual(
      [phaseOfTools([3, 1, 0, 0, 0, 0]), phaseOfTools([2, 2, 0, 0, 0, 0]), phaseOfTools([0, 0, 5, 0, 0, 0])],
      ['research', 'edit', 'talk'],
    );
    assert.equal(mainToolFamily([0, 0, 0, 4, 4, 0]), 'MCP');
    assert.equal(mainToolFamily([0, 0, 0, 0, 0, 0]), '');
    // 調査・編集は分類で出すので数えない
    assert.equal(mainToolFamily([9, 7, 1, 0, 0, 0]), 'Bash');
    assert.equal(mainToolFamily([9, 7, 0, 0, 0, 0]), '');
  });
});

describe('スキルの重さ', () => {
  it('percentile は標本の値そのものを返す（最近傍順位法）', () => {
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile([5], 0.9), 5);
    assert.equal(percentile([4, 1, 3, 2], 0.5), 2);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  });

  it('スキルごとに中央値・P90・合計を出し、指定した列の大きい順に並べる', () => {
    // [名前, 人が打ったか, トークン, 出力, 連続稼働, サブエージェント数, ツール数, 滞留]
    const samples = [
      ['commit', 1, 100, 10, 60000, 0, 2, 50],
      ['commit', 0, 300, 30, 120000, 1, 4, 150],
      ['commit', 0, 200, 20, 90000, 0, 3, 100],
      ['review', 0, 150, 90, 600000, 3, 20, 10],
    ];
    const rows = skillWeightRows(samples);
    assert.deepEqual(
      rows.map((row) => [row.key, row.runs, row.human, row.tokens, row.tokensP90, row.output, row.activeMs]),
      [
        ['commit', 3, 1, 200, 300, 20, 90000],
        ['review', 1, 0, 150, 150, 90, 600000],
      ],
    );
    assert.deepEqual([rows[0].totalTokens, rows[0].totalResident, rows[0].resident], [600, 300, 100]);
    assert.deepEqual(
      skillWeightRows(samples, 'activeMs').map((row) => row.key),
      ['review', 'commit'],
    );
    assert.deepEqual(skillWeightRows(undefined), []);
  });

  it('summarizePeriod が期間内の標本を集める（無い日は空）', () => {
    const sessions = [
      {
        sessionId: 'a',
        cwd: '/w/app',
        headless: false,
        days: {
          '2026-11-16': {
            stretches: [],
            commits: 0,
            prs: 0,
            activeMs: 0,
            models: {},
            approvals: [],
            skills: {},
            skillCosts: [['x', 0, 1, 1, 0, 0, 0, 0]],
          },
          '2026-11-17': { stretches: [], commits: 0, prs: 0, activeMs: 0, models: {}, approvals: [], skills: {} },
          '2026-11-01': {
            stretches: [],
            commits: 0,
            prs: 0,
            activeMs: 0,
            models: {},
            approvals: [],
            skills: {},
            skillCosts: [['y', 0, 1, 1, 0, 0, 0, 0]],
          },
        },
      },
    ];
    const total = summarizePeriod(sessions, { launch: 'all', project: '' }, WEEK);
    assert.deepEqual(
      total.skillCosts.map((sample) => sample[0]),
      ['x'],
    );
  });
});

describe('スキルのコスパ', () => {
  it('使ったスキルの名前を一覧の名前（プラグイン:スキル・名前 (別名)）に寄せる', () => {
    const resolve = skillNameResolver(['commit', 'slack:send', 'a:pdf', 'b:pdf', 'ship-local (ship)']);
    assert.equal(resolve('commit'), 'commit');
    assert.equal(resolve('/commit'), 'commit');
    assert.equal(resolve('send'), 'slack:send');
    // 2 つのプラグインにある名前は決められない
    assert.equal(resolve('pdf'), 'pdf');
    assert.equal(resolve('ship'), 'ship-local (ship)');
    assert.equal(resolve('ship-local'), 'ship-local (ship)');
    assert.equal(resolve('other'), 'other');
  });

  const listings = { s1: { alpha: 10, beta: 20, '': 5 }, s2: { alpha: 10, 'p:gamma': 4 } };
  const total = {
    skillListing: { s1: 3, s2: 2 },
    skillExec: { alpha: [100, 4], gamma: [30, 3], extra: [7, 1] },
    skillSessions: { alpha: 2, gamma: 1, extra: 1 },
  };
  const result = skillCostRows(total, listings);
  const row = (name) => result.rows.find((r) => r.name === name);

  it('固定は一覧のトークン × 送信数、変動・使用は名前を寄せて足す', () => {
    assert.deepEqual(row('alpha'), {
      name: 'alpha',
      resident: 50,
      sends: 5,
      perSend: 10,
      exec: 100,
      used: 2,
      perUse: 50,
      ratio: 2,
      unused: false,
    });
    assert.deepEqual([row('p:gamma').exec, row('p:gamma').used, row('p:gamma').ratio], [30, 1, 30 / 8]);
    assert.equal(row('beta').unused, true);
    // 一覧に無いスキルも出す（固定 0 なので比は出せない）
    assert.deepEqual([row('extra').resident, row('extra').ratio, row('extra').unused], [0, null, false]);
  });

  it('未使用の件数・トークンと、一覧全体（分けられない分を含む）に占める割合', () => {
    assert.equal(result.unsplit, 15);
    assert.equal(result.unused, 1);
    assert.equal(result.unusedTokens, 60);
    assert.equal(result.unusedShare, 60 / (50 + 60 + 8 + 15));
    // 呼んだ日が期間の外でも、本文を載せて送った分（変動）があれば未使用にしない
    const carried = skillCostRows(
      { skillListing: { s1: 1 }, skillExec: { beta: [9, 1] }, skillSessions: {} },
      listings,
    );
    assert.deepEqual(
      carried.rows.filter((r) => r.unused).map((r) => r.name),
      ['alpha'],
    );
    assert.deepEqual(skillCostRows(null, null), {
      rows: [],
      unsplit: 0,
      unused: 0,
      unusedTokens: 0,
      unusedShare: null,
    });
  });

  it('並べ替え: 比の昇順は未使用が先・比の無いものが最後、同じ値は固定の多い順', () => {
    const names = (key, dir) => sortSkillCostRows(result.rows, key, dir).map((r) => r.name);
    assert.deepEqual(names('ratio', 'asc'), ['beta', 'alpha', 'p:gamma', 'extra']);
    assert.deepEqual(names('resident', 'desc'), ['beta', 'alpha', 'p:gamma', 'extra']);
    assert.deepEqual(names('name', 'asc'), ['alpha', 'beta', 'extra', 'p:gamma']);
    assert.deepEqual(names('perUse', 'desc'), ['alpha', 'p:gamma', 'extra', 'beta']);
    assert.deepEqual(names('unknown', 'asc'), names('ratio', 'asc'));
  });
});

describe('percentile / summarizeRuns', () => {
  it('最近傍順位法で、空なら null', () => {
    assert.equal(percentile([], 0.9), null);
    assert.equal(percentile([5], 0.9), 5);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
    assert.equal(percentile([3, 1, 2], 0.5), 2);
  });

  it('区間を長さで分け、介入の種類を数える。done は介入に入れず、知らない種類は捨てる', () => {
    const min = 60000;
    const summary = summarizeRuns([
      [30_000, 0],
      [min, 1],
      [5 * min, 2],
      [15 * min, 3],
      [10 * min, 4],
      [2 * min, 9],
    ]);
    assert.deepEqual(summary.runBuckets, [1, 2, 2, 1]);
    assert.deepEqual(summary.interventions, [1, 1, 1, 1]);
    assert.deepEqual([summary.runs, summary.interventionCount, summary.doneRuns], [6, 4, 1]);
    assert.equal(summary.runShare, 15 / 33.5);
    assert.equal(summarizeRuns([]).runShare, null);
  });
});
