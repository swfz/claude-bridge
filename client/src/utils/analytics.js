import { parseCwd } from './cwdLabel.js';
import { projectOf, shiftWeek, startOfWeek } from './calendar.js';
import { shortModelName } from './modelLabel.js';

// Analytics 画面の組み立て。表示に依存しない計算はここに寄せる。

export const ANALYTICS_WEEKS = 12;
const LONG_TURN_MS = 15 * 60000;
// 連続稼働時間の分布の区切り（未満）。最後の区分は上限なし
const STRETCH_BOUNDS_MS = [1, 5, 15, 60].map((m) => m * 60000);
export const STRETCH_LABELS = ['1 分未満', '1〜5 分', '5〜15 分', '15〜60 分', '60 分以上'];

export const STRETCH_TITLE =
  '1 回の指示で Claude が動き続けた時間。質問への回答や許可を待った時間は除き、' +
  'サブエージェントに任せて待っていた時間は含む。claude -p は、絞り込みで選んだときだけ数える';

export const APPROVAL_TITLE =
  '「ok」「merge ok」のように、承認だけを返した 10 文字以内の指示。最初にどこまで任せるかを伝えておけば減らせる。' +
  '何の承認かは、直前の Claude の応答の末尾から推定している';
const APPROVAL_KINDS = [
  ['merge', 'マージ'],
  ['deliver', 'コミット・PR'],
  ['proceed', '着手・続行'],
];
const LONG_WAIT_MS = 30 * 60000;

// 人が介入するまでの区間（サーバーの RUN_ENDS と同じ順）。done は介入ではない（応答を終えて次の指示が来た）
const RUN_ENDS = ['permission', 'question', 'approval', 'interrupt', 'done'];
export const INTERVENTIONS = [
  { key: 'permission', label: '許可・拒否' },
  { key: 'question', label: '質問への回答' },
  { key: 'approval', label: '承認だけの返事' },
  { key: 'interrupt', label: '割り込み' },
];
// 区間の長さの区切り（未満）。最後の区分は上限なし
const RUN_BOUNDS_MS = [1, 5, 15].map((m) => m * 60000);
export const RUN_LABELS = ['〜1 分', '〜5 分', '〜15 分', '15 分〜'];

export const AUTONOMY_TITLE =
  '人が触れるまで Claude が動き続けた区間ごとに数える。区間は、ツールの許可・拒否、質問への回答、' +
  '承認だけの返事、割り込み（Esc などでの中断）、次の指示のどれかで区切る。' +
  '待っていた時間は含まず、サブエージェントに任せて待っていた時間は含む。サブエージェントの中での許可は数えない。' +
  '許可・拒否の記録は 2026-10-07 以降にしか無いので、それより前の週は許可で区切れず、区間が長めに出る';
export const RUN_SHARE_TITLE = `AI 稼働のうち、15 分以上続いた区間の割合（任せられた度合い）\n${AUTONOMY_TITLE}`;

export function dateKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return [y, m - 1, d];
}

export const keyMs = (key) => new Date(...parseKey(key)).getTime();

export function addDays(key, days) {
  const [y, m, d] = parseKey(key);
  return dateKey(new Date(y, m, d + days));
}

// 期間は {from, to}（ローカル日付。両端を含む）。from が null なら全期間
export const inPeriod = (key, { from, to }) => (!from || key >= from) && key <= to;

// 月曜から日曜までの count 週。最後の週は ms を含む週
export function weeksPeriod(ms, count = 1) {
  const monday = startOfWeek(ms);
  return { from: dateKey(shiftWeek(monday, 1 - count)), to: addDays(dateKey(monday), 6) };
}

export const PERIOD_PRESETS = [
  { key: 'week', label: '今週', count: 1 },
  { key: '4w', label: '4 週', count: 4 },
  { key: '12w', label: '12 週', count: ANALYTICS_WEEKS },
  { key: 'all', label: '全期間', count: null },
];

export function presetPeriod({ count }, now = Date.now()) {
  const period = weeksPeriod(now, count ?? 1);
  return count ? period : { ...period, from: null };
}

// 日数。夏時間をまたいでも日付で数える
export function periodDays({ from, to }) {
  return from ? Math.round((Date.UTC(...parseKey(to)) - Date.UTC(...parseKey(from))) / 86400000) + 1 : Infinity;
}

// 同じ長さだけ前後にずらす。全期間には前後が無い
export function shiftPeriod(period, direction) {
  if (!period.from) return null;
  const days = periodDays(period) * direction;
  return { from: addDays(period.from, days), to: addDays(period.to, days) };
}

// 使い方の絞り込み。launch は 'all' | 'interactive' | 'headless'、project はプロジェクト名（'' なら全部）
export const LAUNCHES = [
  { key: 'all', label: 'すべて', title: '対話と claude -p の両方。指示の数と連続稼働は対話だけを数える' },
  { key: 'interactive', label: '対話', title: '人が開いて指示したセッションだけ' },
  {
    key: 'headless',
    label: 'claude -p',
    title: '定期実行などの非対話（claude -p）だけ。指示の数と連続稼働もその分を数える',
  },
];

export const matchesSlice = (session, { launch, project }) =>
  (launch === 'all' || !!session.headless === (launch === 'headless')) && (!project || projectOf(session) === project);

// 絞り込みの選択肢（AI 稼働の多い順）
export function projectOptions(sessions) {
  const totals = new Map();
  for (const session of sessions || []) {
    const name = projectOf(session);
    const ms = Object.values(session.days).reduce((sum, day) => sum + day.activeMs, 0);
    totals.set(name, (totals.get(name) || 0) + ms);
  }
  return [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 最近傍順位法のパーセンタイル（p は 0〜1）
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

const bucketIndex = (bounds, ms) => {
  const index = bounds.findIndex((bound) => ms < bound);
  return index === -1 ? bounds.length : index;
};

// 区間 [連続稼働 ms, 終わり方の添字] の集計。介入の内訳は INTERVENTIONS の順で、done は別に数える
export function summarizeRuns(runs) {
  const runBuckets = RUN_LABELS.map(() => 0);
  const interventions = INTERVENTIONS.map(() => 0);
  let runMs = 0;
  let longRunMs = 0;
  let doneRuns = 0;
  for (const [ms, end] of runs) {
    runBuckets[bucketIndex(RUN_BOUNDS_MS, ms)] += 1;
    runMs += ms;
    if (ms >= LONG_TURN_MS) longRunMs += ms;
    if (RUN_ENDS[end] === 'done') doneRuns += 1;
    else if (end >= 0 && end < interventions.length) interventions[end] += 1;
  }
  const interventionCount = interventions.reduce((sum, n) => sum + n, 0);
  return {
    runs: runs.length,
    runBuckets,
    interventions,
    interventionCount,
    doneRuns,
    // 任せられた度合い。分子と分母はどちらも区間から出す（AI 稼働時間とは数え方が違うため混ぜない）
    runShare: runMs > 0 ? longRunMs / runMs : null,
  };
}

// サーバーのセッション × 日の内訳を、絞り込みと期間に合うものだけ足す。未取得なら null
export function summarizePeriod(sessions, slice, period) {
  if (!sessions) return null;
  const stretches = [];
  const runs = [];
  const total = {
    headlessTurns: 0,
    commits: 0,
    prs: 0,
    activeMs: 0,
    tokens: 0,
    models: {},
    approvalList: [],
    skills: {},
    mcp: {},
    skillCosts: [],
    skillListing: {},
    skillExec: {},
    skillSessions: {},
  };
  for (const session of sessions) {
    if (!matchesSlice(session, slice)) continue;
    const usedSkills = new Set();
    for (const [date, day] of Object.entries(session.days)) {
      if (!inPeriod(date, period)) continue;
      for (const name of Object.keys(day.skills)) usedSkills.add(name);
      for (const [sig, count] of Object.entries(day.skillListing || {})) {
        total.skillListing[sig] = (total.skillListing[sig] || 0) + count;
      }
      for (const [name, [tokens, count]] of Object.entries(day.skillExec || {})) {
        const cost = (total.skillExec[name] ||= [0, 0]);
        cost[0] += tokens;
        cost[1] += count;
      }
      total.commits += day.commits;
      total.prs += day.prs;
      total.activeMs += day.activeMs;
      if (session.headless) total.headlessTurns += day.stretches.length;
      // claude -p は人が間に入らないので、対話と一緒に見るときは連続稼働に混ぜない
      if (!session.headless || slice.launch === 'headless') {
        stretches.push(...day.stretches);
        runs.push(...(day.runs || []));
        total.approvalList.push(...day.approvals);
      }
      for (const [name, [human, claude]] of Object.entries(day.skills)) {
        const counts = (total.skills[name] ||= [0, 0]);
        counts[0] += human;
        counts[1] += claude;
      }
      for (const [name, count] of Object.entries(day.mcp || {})) total.mcp[name] = (total.mcp[name] || 0) + count;
      total.skillCosts.push(...(day.skillCosts || []));
      for (const [model, tokens] of Object.entries(day.models)) {
        total.models[model] = (total.models[model] || 0) + tokens;
        if (!model.endsWith('|advisor')) total.tokens += tokens;
      }
    }
    for (const name of usedSkills) total.skillSessions[name] = (total.skillSessions[name] || 0) + 1;
  }
  const buckets = STRETCH_LABELS.map(() => 0);
  for (const ms of stretches) buckets[bucketIndex(STRETCH_BOUNDS_MS, ms)] += 1;
  const longTurns = stretches.filter((ms) => ms >= LONG_TURN_MS).length;
  return {
    ...total,
    turns: stretches.length,
    approvals: total.approvalList.length,
    longTurns,
    longShare: stretches.length > 0 ? longTurns / stretches.length : null,
    medianMs: median(stretches),
    p90Ms: percentile(stretches, 0.9),
    buckets,
    ...summarizeRuns(runs),
  };
}

// ヒートマップの 12 週。未取得でも枠を返す（届いたときに並びが動かないように）
export function buildWeekRows(sessions, slice, now = Date.now()) {
  const thisWeek = startOfWeek(now);
  return Array.from({ length: ANALYTICS_WEEKS }, (_, i) => {
    const startMs = shiftWeek(thisWeek, i - ANALYTICS_WEEKS + 1);
    const period = weeksPeriod(startMs);
    return { key: period.from, startMs, period, ...summarizePeriod(sessions, slice, period) };
  });
}

// ヒートマップの濃さ（0〜4）。その指標で最大の週に対する割合を 4 等分し、0 と未取得は 0 にする
export function weekHeatLevel(value, max) {
  if (!value || value < 0 || !max) return 0;
  return Math.min(4, Math.ceil((value / max) * 4));
}

export const formatShare = (ratio) => (ratio === null || ratio === undefined ? '—' : `${(ratio * 100).toFixed(1)}%`);

// 連続稼働時間。短いものが多いので 1 時間未満は分の小数まで出す
export function formatStretch(ms) {
  if (ms === null || ms === undefined) return '—';
  const minutes = ms / 60000;
  if (minutes < 10) return `${minutes.toFixed(1)}分`;
  if (minutes < 60) return `${Math.round(minutes)}分`;
  return `${Math.floor(minutes / 60)}時間${Math.round(minutes % 60)}分`.replace('時間0分', '時間');
}

// AI 稼働の内訳。重なりは無く、足すと AI 稼働になる。並びは棒と凡例の順
export const BUSY_PARTS = [
  { key: 'main', label: 'メイン' },
  { key: 'subagent', label: 'サブエージェント' },
  { key: 'advisor', label: 'advisor' },
];

export const BUSY_PARTS_TITLE =
  'メインはサブエージェントと advisor を除いた残りで、サブエージェントの完了を待つ Agent ツールの時間も含む' +
  '（呼び出しごとの合算なので、その間のサブエージェントの稼働とは両方に数える）。' +
  'advisor は呼び出しから結果までの時間で、サブエージェントが呼んだ分も含む';

const emptyParts = () => ({ main: 0, subagent: 0, advisor: 0 });

// 棒の項目の内訳を合計する（凡例に添える）
export function sumBusyParts(items) {
  const total = emptyParts();
  for (const { parts } of items) for (const { key } of BUSY_PARTS) total[key] += parts[key];
  return total;
}

// プロジェクト別の AI 稼働時間（多い順・全件）。parts は値の内訳
export function projectBusy(sessions, { period, slice, colorOf }) {
  const items = new Map();
  for (const session of sessions || []) {
    if (!matchesSlice(session, slice)) continue;
    let ms = 0;
    const parts = emptyParts();
    for (const [date, day] of Object.entries(session.days)) {
      if (!inPeriod(date, period)) continue;
      ms += day.activeMs;
      parts.main += day.activeMs - day.subagentMs - day.advisorMs;
      parts.subagent += day.subagentMs;
      parts.advisor += day.advisorMs;
    }
    if (ms <= 0) continue;
    const name = projectOf(session);
    const item = items.get(name) || { key: name, label: name, value: 0, color: null, parts: emptyParts() };
    item.value += ms;
    for (const { key } of BUSY_PARTS) item.parts[key] += parts[key];
    item.color ||= (session.cwd && colorOf?.(session.cwd)) || null;
    items.set(name, item);
  }
  return [...items.values()].sort((a, b) => b.value - a.value);
}

// モデル別のトークン（多い順）。advisor の分は別の行にする
export function modelRows(models) {
  return Object.entries(models || {})
    .map(([key, value]) => {
      const [model, advisor] = key.split('|');
      return { key, label: `${shortModelName(model) || model}${advisor ? '（advisor）' : ''}`, title: model, value };
    })
    .sort((a, b) => b.value - a.value);
}

// 承認だけの返事を種類ごとに数える（種類の順は固定）。1 件も無ければ空
export function approvalRows(list) {
  if (!list?.length) return [];
  return APPROVAL_KINDS.map(([key, label]) => ({
    key,
    label,
    value: list.filter(([kind]) => kind === key).length,
  }));
}

// 承認の割合と、返すまでの時間。待ち時間の分からないもの（Claude の作業中に送ったものなど）は時間に入れない
export function approvalSummary(list, turns) {
  if (!list?.length) return '';
  const waits = list.map(([, ms]) => ms).filter((ms) => ms !== null);
  const parts = [`指示の ${formatShare(list.length / turns)}`];
  if (waits.length > 0) {
    parts.push(`返すまで中央値 ${formatStretch(median(waits))}`);
    parts.push(`30 分以上 ${waits.filter((ms) => ms >= LONG_WAIT_MS).length} 件`);
  }
  return parts.join(' · ');
}

// スキル別の回数（多い順・全件）。human は自分で打った分で、残りは Claude が呼んだ分
export function skillRows(skills) {
  return Object.entries(skills || {})
    .map(([name, [human, claude]]) => ({
      key: name,
      label: name,
      human,
      value: human + claude,
      title: `${name}\n自分で呼んだ ${human} 回・Claude が呼んだ ${claude} 回`,
    }))
    .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
}

// スキルの重さの表の列。key は skillWeightRows() の行の値。中央値は percentile(0.5)（median() と違い標本の値そのもの）
export const SKILL_WEIGHT_COLUMNS = [
  { key: 'runs', label: '回数', title: '期間内に呼んだ回数' },
  {
    key: 'tokens',
    label: 'トークン',
    title:
      '呼んでから次の人の指示か次のスキル呼び出しまでの、本体とサブエージェントのトークン（入力・キャッシュ・出力の合計）の中央値',
  },
  { key: 'tokensP90', label: 'P90', title: 'トークンの 90 パーセンタイル（10 回に 1 回はこれ以上かかる）' },
  {
    key: 'output',
    label: '出力',
    title: 'そのうち出力トークンの中央値。入力は会話が長いほど増えるので、スキル自体の仕事量はこちらで比べる',
  },
  { key: 'activeMs', label: '連続稼働', title: '呼んでからの連続稼働（「1 指示の連続稼働」と同じ数え方）の中央値' },
  { key: 'activeP90', label: 'P90', title: '連続稼働の 90 パーセンタイル' },
  { key: 'agents', label: 'サブ', title: '呼んでいる間に始まったサブエージェントの数の中央値' },
  { key: 'tools', label: 'ツール', title: '呼んでいる間のツール呼び出し数（本体のみ）の中央値' },
  {
    key: 'resident',
    label: '滞留',
    title:
      '本文がコンテキストに載ったまま送られた分（本文のトークン × 以降のリクエスト数。圧縮で外れ、載せ直されたら戻る）の 1 回あたりの中央値',
  },
];

// スキルごとの呼び出し後のコスト。標本は [名前, 人が打ったか, トークン, 出力, 連続稼働 ms, サブエージェント数, ツール数, 滞留]
export function skillWeightRows(samples, sortKey = 'tokens') {
  const groups = new Map();
  for (const sample of samples || []) {
    const list = groups.get(sample[0]) || [];
    list.push(sample);
    groups.set(sample[0], list);
  }
  const pick = (list, i) => list.map((sample) => sample[i]);
  const rows = [...groups].map(([name, list]) => ({
    key: name,
    label: name,
    runs: list.length,
    human: list.filter((sample) => sample[1]).length,
    tokens: percentile(pick(list, 2), 0.5),
    tokensP90: percentile(pick(list, 2), 0.9),
    output: percentile(pick(list, 3), 0.5),
    activeMs: percentile(pick(list, 4), 0.5),
    activeP90: percentile(pick(list, 4), 0.9),
    agents: percentile(pick(list, 5), 0.5),
    tools: percentile(pick(list, 6), 0.5),
    resident: percentile(pick(list, 7), 0.5),
    totalTokens: pick(list, 2).reduce((sum, value) => sum + value, 0),
    totalResident: pick(list, 7).reduce((sum, value) => sum + value, 0),
  }));
  return rows.sort((a, b) => b[sortKey] - a[sortKey] || b.runs - a.runs || a.key.localeCompare(b.key));
}

// MCP のツール名（mcp__<サーバー>__<ツール>）をサーバーとツールに分ける。サーバー名に _ が入るので最後の __ で切る
export function splitMcpName(name) {
  const rest = name.replace(/^mcp__/, '');
  const at = rest.lastIndexOf('__');
  return at > 0 ? [rest.slice(0, at), rest.slice(at + 2)] : [rest, ''];
}

// 表示用のサーバー名と経路。claude.ai のコネクタ（claude_ai_）とプラグイン（plugin_<プラグイン>_）の前置きを外す
function mcpServerName(server) {
  const connector = server.match(/^claude_ai_(.+)$/);
  if (connector) return [connector[1], 'claude.ai'];
  const plugin = server.match(/^plugin_[^_]+_(.+)$/);
  return plugin ? [plugin[1], 'プラグイン'] : [server, ''];
}

const MCP_TOOLS_IN_TITLE = 10;

// MCP サーバー別の呼び出し回数（多い順・全件）。title にツール別の回数（多い順に 10 件まで）
export function mcpRows(calls) {
  const servers = new Map();
  for (const [name, count] of Object.entries(calls || {})) {
    const [server, tool] = splitMcpName(name);
    const item = servers.get(server) || { key: server, name: mcpServerName(server), value: 0, tools: [] };
    item.value += count;
    item.tools.push([tool, count]);
    servers.set(server, item);
  }
  // 同じサービスの別経路（slack のプラグインと claude.ai の Slack など）は名前がぶつかるので、そのときだけ経路を添える。
  // 常に添えると長くなり、名前の方が欄の幅で切れる
  const nameCounts = new Map();
  for (const { name } of servers.values())
    nameCounts.set(name[0].toLowerCase(), (nameCounts.get(name[0].toLowerCase()) || 0) + 1);
  return [...servers.values()]
    .map(({ tools, name: [name, via], ...item }) => {
      const label = via && nameCounts.get(name.toLowerCase()) > 1 ? `${name}（${via}）` : name;
      const sorted = tools.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const lines = sorted.slice(0, MCP_TOOLS_IN_TITLE).map(([tool, count]) => `${tool} ${count} 回`);
      if (sorted.length > MCP_TOOLS_IN_TITLE) lines.push(`ほか ${sorted.length - MCP_TOOLS_IN_TITLE} 種類`);
      return { ...item, label, title: [item.key, ...lines].join('\n') };
    })
    .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
}

// ツールの種類（サーバーの TOOL_FAMILIES と同じ順）
export const TOOL_FAMILY_LABELS = ['調査', '編集', 'Bash', 'MCP', 'サブエージェント', 'その他'];
const PHASE_LABELS = { research: '調査', edit: '実装', talk: '対話' };

// 調査 / 実装 / 対話。カレンダーの phaseOf と同じく、編集系が調査系以上なら実装
export function phaseOfTools(tools) {
  const [research, edit] = tools;
  if (edit > 0 && edit >= research) return 'edit';
  if (research > 0) return 'research';
  return 'talk';
}

// 調査・編集を除いて一番多く呼んだツールの種類（無ければ ''）。調査・編集は phaseOfTools で出しているので、
// 並べると「調査 · 調査」と重なる
export function mainToolFamily(tools) {
  let best = -1;
  tools.forEach((count, i) => {
    if (i < 2) return;
    if (count > 0 && (best === -1 || count > tools[best])) best = i;
  });
  return best === -1 ? '' : TOOL_FAMILY_LABELS[best];
}

// セッションの一覧（AI 稼働の多い順）。parts は AI 稼働の内訳、tools はツールの種類別の回数
export function sessionRows(sessions, { period, slice }) {
  const rows = [];
  for (const session of sessions || []) {
    if (!matchesSlice(session, slice)) continue;
    const parts = emptyParts();
    const tools = TOOL_FAMILY_LABELS.map(() => 0);
    let value = 0;
    for (const [date, day] of Object.entries(session.days)) {
      if (!inPeriod(date, period)) continue;
      value += day.activeMs;
      parts.main += day.activeMs - day.subagentMs - day.advisorMs;
      parts.subagent += day.subagentMs;
      parts.advisor += day.advisorMs;
      (day.tools || []).forEach((count, i) => (tools[i] += count));
    }
    if (value <= 0) continue;
    const phase = phaseOfTools(tools);
    rows.push({
      sessionId: session.sessionId,
      projectDir: session.projectDir,
      cwd: session.cwd,
      title: session.title || '',
      project: projectOf(session),
      value,
      parts,
      tools,
      phase: PHASE_LABELS[phase],
      mainTool: mainToolFamily(tools),
    });
  }
  return rows.sort((a, b) => b.value - a.value || a.sessionId.localeCompare(b.sessionId));
}

// 期間の中で始まった長い指示（対話と一緒に見るときは claude -p を混ぜない）。
// 1 週間までは新しい順、それより長ければ長く走れた順
export function longTurnsOf(turns, period, slice) {
  const launch = slice.launch === 'all' ? 'interactive' : slice.launch;
  const matched = (turns || []).filter(
    (t) => matchesSlice(t, { ...slice, launch }) && inPeriod(dateKey(t.startMs), period),
  );
  return periodDays(period) > 7 ? matched.sort((a, b) => b.activeMs - a.activeMs) : matched;
}

export const projectLabel = (turn) => parseCwd(turn.cwd).project || projectOf(turn);

export function formatStartedAt(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// スキルの一覧をスキルごとに分けられなかった分のキー（server/skill-cost.js の UNSPLIT_SKILL）
const UNSPLIT_SKILL = '';

export const SKILL_COST_TITLE =
  'スキルごとの、固定（呼ばなくても毎回載る分＝固定費）と変動（呼んだときに載る分＝変動費）の推定トークン。' +
  '固定はスキル一覧の名前と description で、送信はそれを載せて送った API リクエスト数、1 回はリクエスト 1 回あたり。' +
  '変動は呼んだスキルの SKILL.md の本文で、呼んだ後のリクエストにも圧縮されるまで毎回載る分を足している。' +
  '使用はそのスキルを呼んだセッション数、変動側の 1 回は変動 ÷ 使用（1 セッションあたり）。比は変動 ÷ 固定。' +
  'サブエージェントと claude -p の分も含む。トークンは文字数からの推定（ASCII は 4 文字で 1、それ以外は 1 文字で 1）。' +
  '見出しのクリックで並べ替え（もう一度で逆順）';

// 使ったスキルの名前（Skill ツールの引数・打ったコマンド・本文のディレクトリ名）を一覧の名前に寄せる。
// 一覧はプラグインのスキルを「プラグイン:スキル」、別名つきを「名前 (別名)」で書く
export function skillNameResolver(listed) {
  const exact = new Set(listed);
  const aliases = new Map();
  const add = (alias, name) => {
    if (!alias || exact.has(alias)) return;
    // 2 つ以上に当たる別名（同じスキル名の別プラグインなど）は決められないので使わない
    aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== name ? null : name);
  };
  for (const name of listed) {
    const paren = name.match(/^(.+?) \((.+)\)$/);
    if (paren) {
      add(paren[1], name);
      add(paren[2], name);
    }
    const colon = name.lastIndexOf(':');
    if (colon > 0) add(name.slice(colon + 1), name);
  }
  return (raw) => {
    const name = String(raw).replace(/^\//, '');
    if (exact.has(name)) return name;
    return aliases.get(name) || name;
  };
}

const SKILL_COST_SORTS = {
  name: (row) => row.name,
  resident: (row) => row.resident,
  sends: (row) => row.sends,
  perSend: (row) => row.perSend,
  exec: (row) => row.exec,
  used: (row) => row.used,
  perUse: (row) => row.perUse ?? -1,
  // 未使用（変動 0）を固定が 0 のものより先に。固定が無ければ比は出せない
  ratio: (row) => row.ratio ?? Infinity,
};

// スキルのコスパの行と、未使用の合計。listings はサーバーの skillListings（一覧のキー -> { スキル名: 推定トークン }）
export function skillCostRows(total, listings) {
  const resident = new Map();
  const sends = new Map();
  let unsplit = 0;
  for (const [sig, count] of Object.entries(total?.skillListing || {})) {
    for (const [name, tokens] of Object.entries(listings?.[sig] || {})) {
      if (name === UNSPLIT_SKILL) {
        unsplit += tokens * count;
        continue;
      }
      resident.set(name, (resident.get(name) || 0) + tokens * count);
      sends.set(name, (sends.get(name) || 0) + count);
    }
  }
  const resolve = skillNameResolver([...resident.keys()]);
  const exec = new Map();
  for (const [name, [tokens]] of Object.entries(total?.skillExec || {})) {
    const key = resolve(name);
    exec.set(key, (exec.get(key) || 0) + tokens);
  }
  const used = new Map();
  for (const [name, count] of Object.entries(total?.skillSessions || {})) {
    const key = resolve(name);
    used.set(key, (used.get(key) || 0) + count);
  }
  const names = new Set([...resident.keys(), ...exec.keys(), ...used.keys()]);
  const rows = [...names].map((name) => {
    const r = resident.get(name) || 0;
    const s = sends.get(name) || 0;
    const x = exec.get(name) || 0;
    const u = used.get(name) || 0;
    return {
      name,
      resident: r,
      sends: s,
      perSend: s > 0 ? r / s : 0,
      exec: x,
      used: u,
      perUse: u > 0 ? x / u : null,
      ratio: r > 0 ? x / r : null,
      // 呼んだ日と本文を載せて送った日はずれる（日をまたぐセッション・/branch の分岐先）ので、変動があれば未使用にしない
      unused: r > 0 && u === 0 && x === 0,
    };
  });
  const unusedRows = rows.filter((row) => row.unused);
  const unusedTokens = unusedRows.reduce((sum, row) => sum + row.resident, 0);
  const listTotal = rows.reduce((sum, row) => sum + row.resident, 0) + unsplit;
  return {
    rows,
    unsplit,
    unused: unusedRows.length,
    unusedTokens,
    unusedShare: listTotal > 0 ? unusedTokens / listTotal : null,
  };
}

// 並べ替え。dir は 'desc' / 'asc'。同じ値は固定の多い順、名前順
export function sortSkillCostRows(rows, key, dir) {
  const value = SKILL_COST_SORTS[key] || SKILL_COST_SORTS.ratio;
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    const order = typeof va === 'string' ? va.localeCompare(vb) : va === vb ? 0 : va < vb ? -1 : 1;
    return sign * order || b.resident - a.resident || a.name.localeCompare(b.name);
  });
}
