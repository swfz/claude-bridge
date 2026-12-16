import { parseCwd } from './cwdLabel.js';
import { projectOf, shiftWeek, startOfWeek, weekDayStarts } from './calendar.js';
import { bucketDays } from './heatmap.js';
import { shortModelName } from './modelLabel.js';

// Analytics 画面の組み立て。表示に依存しない計算はここに寄せる。

export const ANALYTICS_WEEKS = 12;
// サーバーの STRETCH_BOUNDS_MS の区切りに対応する
export const STRETCH_LABELS = ['1 分未満', '1〜5 分', '5〜15 分', '15〜60 分', '60 分以上'];

export const STRETCH_TITLE =
  '1 回の指示で Claude が動き続けた時間。質問への回答や許可を待った時間は除き、' +
  'サブエージェントに任せて待っていた時間は含む。claude -p は含めない';

export function dateKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 週ごとの行。未取得でも 12 週分の枠を返す（届いたときに並びが動かないように、値は null にする）
export function buildWeekRows({ heatmapDays, weeks, now = Date.now(), count = ANALYTICS_WEEKS }) {
  const buckets = new Map(bucketDays(heatmapDays || [], 'week').map((b) => [dateKey(startOfWeek(dateMs(b.from))), b]));
  const stats = new Map((weeks || []).map((w) => [w.from, w]));
  const thisWeek = startOfWeek(now);
  return Array.from({ length: count }, (_, i) => {
    const startMs = shiftWeek(thisWeek, i - count + 1);
    const key = dateKey(startMs);
    const bucket = buckets.get(key);
    const stat = stats.get(key);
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

// その週のプロジェクト別 AI 稼働時間（多い順）。上位以外は「その他」にまとめる
export function projectBusy(sessions, { weekStartMs, slotMs, colorOf, limit = 8 } = {}) {
  const starts = weekDayStarts(weekStartMs);
  const end = starts[starts.length - 1];
  const items = new Map();
  for (const session of sessions || []) {
    let ms = 0;
    for (const slot of session.slots || []) {
      const at = slot[0] * slotMs;
      if (at >= weekStartMs && at < end) ms += slot[5] || 0;
    }
    if (ms <= 0) continue;
    const name = projectOf(session);
    const item = items.get(name) || { key: name, label: name, value: 0, color: null };
    item.value += ms;
    item.color ||= (session.cwd && colorOf?.(session.cwd)) || null;
    items.set(name, item);
  }
  return foldTail(
    [...items.values()].sort((a, b) => b.value - a.value),
    limit,
  );
}

function foldTail(items, limit) {
  if (items.length <= limit) return items;
  const rest = items.slice(limit - 1);
  return [
    ...items.slice(0, limit - 1),
    { key: 'other', label: `その他 ${rest.length} 件`, value: rest.reduce((sum, i) => sum + i.value, 0), color: null },
  ];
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

// その週に始まった長い指示
export function longTurnsOf(turns, weekStartMs) {
  const end = shiftWeek(weekStartMs, 1);
  return (turns || []).filter((t) => t.startMs >= weekStartMs && t.startMs < end);
}

export const projectLabel = (turn) => parseCwd(turn.cwd).project || projectOf(turn);

export function formatStartedAt(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
