import { parseCwd } from './cwdLabel.js';
import { projectOf, shiftWeek, startOfWeek } from './calendar.js';
import { bucketDays } from './heatmap.js';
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

export function dateKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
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
    const ms = Object.values(session.weeks).reduce((sum, week) => sum + week.activeMs, 0);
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

// サーバーのセッション × 週の内訳を、絞り込みに合うものだけ週ごとに足す
export function summarizeWeeks(analytics, slice) {
  if (!analytics) return [];
  const weeks = new Map(
    analytics.weeks.map((from) => [
      from,
      {
        from,
        stretches: [],
        headlessTurns: 0,
        commits: 0,
        prs: 0,
        activeMs: 0,
        tokens: 0,
        models: {},
        approvalList: [],
        skills: {},
      },
    ]),
  );
  for (const session of analytics.sessions) {
    if (!matchesSlice(session, slice)) continue;
    for (const [from, cell] of Object.entries(session.weeks)) {
      const week = weeks.get(from);
      if (!week) continue;
      week.commits += cell.commits;
      week.prs += cell.prs;
      week.activeMs += cell.activeMs;
      if (session.headless) week.headlessTurns += cell.stretches.length;
      // claude -p は人が間に入らないので、対話と一緒に見るときは連続稼働に混ぜない
      if (!session.headless || slice.launch === 'headless') {
        week.stretches.push(...cell.stretches);
        week.approvalList.push(...cell.approvals);
      }
      for (const [name, [human, claude]] of Object.entries(cell.skills)) {
        const counts = (week.skills[name] ||= [0, 0]);
        counts[0] += human;
        counts[1] += claude;
      }
      for (const [model, tokens] of Object.entries(cell.models)) {
        week.models[model] = (week.models[model] || 0) + tokens;
        if (!model.endsWith('|advisor')) week.tokens += tokens;
      }
    }
  }
  return [...weeks.values()].map(({ stretches, ...week }) => {
    const buckets = new Array(STRETCH_LABELS.length).fill(0);
    for (const ms of stretches) {
      const index = STRETCH_BOUNDS_MS.findIndex((bound) => ms < bound);
      buckets[index === -1 ? buckets.length - 1 : index] += 1;
    }
    return {
      ...week,
      turns: stretches.length,
      approvals: week.approvalList.length,
      longTurns: stretches.filter((ms) => ms >= LONG_TURN_MS).length,
      medianMs: median(stretches),
      buckets,
    };
  });
}

// 週ごとの行。稼働とトークンは、絞り込んでいなければヒートマップの値を使う。
// 未取得でも 12 週分の枠を返す（届いたときに並びが動かないように、値は null にする）
export function buildWeekRows({ heatmapDays, weeks, sliced = false, now = Date.now(), count = ANALYTICS_WEEKS }) {
  const buckets = new Map(bucketDays(heatmapDays || [], 'week').map((b) => [dateKey(startOfWeek(dateMs(b.from))), b]));
  const stats = new Map((weeks || []).map((w) => [w.from, w]));
  const thisWeek = startOfWeek(now);
  return Array.from({ length: count }, (_, i) => {
    const startMs = shiftWeek(thisWeek, i - count + 1);
    const key = dateKey(startMs);
    const stat = stats.get(key);
    const bucket = sliced ? stat : buckets.get(key);
    return {
      key,
      startMs,
      activeMs: bucket ? bucket.activeMs : null,
      tokens: bucket ? bucket.tokens : null,
      turns: stat ? stat.turns : null,
      longTurns: stat ? stat.longTurns : null,
      longShare: stat && stat.turns > 0 ? stat.longTurns / stat.turns : null,
      medianMs: stat ? stat.medianMs : null,
      buckets: stat ? stat.buckets : null,
      headlessTurns: stat ? stat.headlessTurns : null,
      commits: stat ? stat.commits : null,
      prs: stat ? stat.prs : null,
      models: stat ? stat.models : null,
      approvals: stat ? stat.approvals : null,
      approvalList: stat ? stat.approvalList : null,
      skills: stat ? stat.skills : null,
    };
  });
}

function dateMs(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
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

// プロジェクト別の AI 稼働時間（多い順・全件）。week（月曜の日付）を省くと全期間
export function projectBusy(sessions, { week = null, slice, colorOf } = {}) {
  const items = new Map();
  for (const session of sessions || []) {
    if (!matchesSlice(session, slice)) continue;
    const cells = week ? [session.weeks[week]] : Object.values(session.weeks);
    const ms = cells.reduce((sum, cell) => sum + (cell?.activeMs || 0), 0);
    if (ms <= 0) continue;
    const name = projectOf(session);
    const item = items.get(name) || { key: name, label: name, title: name, value: 0, color: null };
    item.value += ms;
    item.color ||= (session.cwd && colorOf?.(session.cwd)) || null;
    items.set(name, item);
  }
  return [...items.values()].sort((a, b) => b.value - a.value);
}

// 週ごとの集計を 1 つに足す（全期間の内訳用）
export function mergeWeeks(weeks) {
  const total = { turns: 0, buckets: STRETCH_LABELS.map(() => 0), models: {}, approvalList: [], skills: {} };
  for (const week of weeks) {
    total.turns += week.turns;
    week.buckets.forEach((count, i) => (total.buckets[i] += count));
    total.approvalList.push(...week.approvalList);
    for (const [model, tokens] of Object.entries(week.models)) {
      total.models[model] = (total.models[model] || 0) + tokens;
    }
    for (const [name, [human, claude]] of Object.entries(week.skills)) {
      const counts = (total.skills[name] ||= [0, 0]);
      counts[0] += human;
      counts[1] += claude;
    }
  }
  return total;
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

// 長い指示（絞り込みに合うもの。対話と一緒に見るときは claude -p を混ぜない）。
// その週のものは新しい順、weekStartMs が null（全期間）なら長い順
export function longTurnsOf(turns, weekStartMs, slice) {
  const launch = slice.launch === 'all' ? 'interactive' : slice.launch;
  const matched = (turns || []).filter((t) => matchesSlice(t, { ...slice, launch }));
  if (weekStartMs === null) return matched.sort((a, b) => b.activeMs - a.activeMs);
  const end = shiftWeek(weekStartMs, 1);
  return matched.filter((t) => t.startMs >= weekStartMs && t.startMs < end);
}

export const projectLabel = (turn) => parseCwd(turn.cwd).project || projectOf(turn);

export function formatStartedAt(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
