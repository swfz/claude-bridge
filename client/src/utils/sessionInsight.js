// セッション詳細の「サブエージェント」「コンテキスト」タブの整形（純粋関数）

// どのサブエージェントも動いていない間がこれより長ければ、タイムラインでは詰める
export const TIMELINE_GAP_MS = 30 * 60000;
// 詰めた間の幅（全体に対する割合）
const BREAK_RATIO = 0.03;

// タイムラインの目盛り。何日も再開されたセッションでは全体を等倍にするとサブエージェントが点になるので、
// サブエージェントの動いた区間をつなげ（間が TIMELINE_GAP_MS 以内ならつなぐ）、つながらない間は一定の幅に詰める。
// 戻り値の toPct(ms) は 0〜100、breaks は詰めた間の位置（%）と前後の時刻
export function timelineScale(agents) {
  const intervals = (agents || [])
    .filter((a) => a.startMs !== null && a.startMs !== undefined)
    .map((a) => [a.startMs, Math.max(a.startMs, a.endMs ?? a.startMs)])
    .sort((x, y) => x[0] - y[0]);
  if (intervals.length === 0) return null;
  const clusters = [];
  for (const [start, end] of intervals) {
    const last = clusters.at(-1);
    if (last && start - last[1] <= TIMELINE_GAP_MS) last[1] = Math.max(last[1], end);
    else clusters.push([start, end]);
  }
  const breakShare = clusters.length > 1 ? Math.min(0.3, BREAK_RATIO * (clusters.length - 1)) : 0;
  const active = clusters.reduce((sum, [start, end]) => sum + (end - start), 0);
  const unit = (1 - breakShare) / (active || clusters.length);
  const gap = clusters.length > 1 ? breakShare / (clusters.length - 1) : 0;
  const offsets = [];
  let at = 0;
  for (const [start, end] of clusters) {
    offsets.push(at);
    at += (active ? end - start : 1) * unit + gap;
  }
  const toPct = (ms) => {
    let i = clusters.findIndex(([, end]) => ms <= end);
    if (i === -1) i = clusters.length - 1;
    const [start, end] = clusters[i];
    const within = active ? Math.min(Math.max(ms, start), end) - start : 0.5;
    return Math.min(100, (offsets[i] + within * unit) * 100);
  };
  const breaks = clusters.slice(1).map(([start], i) => ({
    pct: (offsets[i + 1] - gap / 2) * 100,
    fromMs: clusters[i][1],
    toMs: start,
  }));
  return { toPct, breaks, startMs: clusters[0][0], endMs: clusters.at(-1)[1] };
}

// タイムラインの棒の位置（%）。時刻が分からなければ null
export function timelineBar({ startMs, endMs }, scale) {
  if (startMs === null || startMs === undefined || !scale) return null;
  const left = scale.toPct(startMs);
  return { left, width: Math.max(0, scale.toPct(endMs ?? startMs) - left) };
}

// 時刻の短い表記（同じ日なら時:分だけ）
export function formatClock(ms, baseMs) {
  if (ms === null || ms === undefined) return '—';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const base = baseMs === null || baseMs === undefined ? null : new Date(baseMs);
  const sameDay = base && base.toDateString() === d.toDateString();
  return sameDay ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

// サブエージェントが使ったトークンの合計（入力・キャッシュ読み書き・出力）
export function agentTokenTotal(tokens) {
  if (!tokens) return 0;
  return tokens.input + tokens.cacheRead + tokens.cacheCreation + tokens.output;
}

// ツールの呼び出し回数の合計と、title に出す内訳（多い順に 10 種類まで）
export function agentToolSummary(tools, errors = 0) {
  const total = (tools || []).reduce((sum, [, count]) => sum + count, 0);
  const lines = (tools || []).slice(0, 10).map(([name, count]) => `${name} ${count}`);
  if ((tools || []).length > 10) lines.push(`ほか ${tools.length - 10} 種類`);
  if (errors > 0) lines.push(`失敗 ${errors}`);
  return { total, title: lines.join('\n') };
}

// フォアグラウンド・バックグラウンドの表示（分からなければ —）
export function launchModeLabel(background) {
  if (background === true) return 'バックグラウンド';
  if (background === false) return 'フォアグラウンド';
  return '—';
}

// 入れ子の深さ（親をたどった数）。親が一覧に無ければそこで止める
export function nestDepth(agent, byId) {
  let depth = 0;
  let parent = agent.parentAgentId;
  const seen = new Set();
  while (parent && byId.has(parent) && !seen.has(parent)) {
    seen.add(parent);
    depth += 1;
    parent = byId.get(parent).parentAgentId;
  }
  return depth;
}

// 経過時間（45秒 / 12分 / 1時間5分）
export function formatSpan(ms) {
  if (ms === null || ms === undefined || ms < 0) return '—';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60 ? `${minutes % 60}分` : ''}`;
}

// コンテキストの推移の折れ線（SVG の points）。x は時刻、y は窓に対する割合（上が 100%）
export function trendPoints(trend, width, height) {
  if (!trend?.length) return '';
  const first = trend[0][0];
  const last = trend[trend.length - 1][0];
  const span = last - first || 1;
  return trend
    .map(([ms, tokens, window]) => {
      const x = trend.length === 1 ? width : ((ms - first) / span) * width;
      const y = height - Math.min(1, tokens / window) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

// 系列色（--series-1〜5）の数。Analytics 画面と同じ
const SERIES_COUNT = 5;

// サブエージェントの種別ごとの系列色の番号（1〜5）。出てきた順に割り当て、6 種類目からは巡回する
export function agentTypeSeries(subagents) {
  const map = new Map();
  for (const agent of subagents || []) {
    const type = agent.agentType || 'agent';
    if (!map.has(type)) map.set(type, (map.size % SERIES_COUNT) + 1);
  }
  return map;
}

// 中身の内訳の色。分類が多いので、性質の近いものをまとめて同じ色にする（0 = 中立色）
//   1: Claude の応答 / 2: ツールの結果 / 3: 人の指示・スキル / 4: MCP / 5: サブエージェントの報告
//   固定部分・添付・要約・推定できない分は会話の中身ではない（または中身が分からない）ので中立色
export function breakdownSeries(key) {
  if (key === 'Claude の応答') return 1;
  if (key.startsWith('ツールの結果')) return 2;
  if (key === '人の指示' || key === 'スキル・通知など') return 3;
  if (key.startsWith('MCP: ')) return 4;
  if (key === 'サブエージェントの報告') return 5;
  return 0;
}

// 内訳の表示名と説明。キーはサーバー（session-insight.js）の分類
const BREAKDOWN_TITLES = {
  固定部分:
    'システムプロンプト・ツール定義など、会話に書かれない分。最初の応答とコンパクト直後の応答の量から、その直前に足された分を引いて見積もっている',
  'Claude の応答': 'Claude が出力した分（本文・思考・ツールの呼び出し）。応答ごとの出力トークンの合計',
  '添付・リマインダー': 'Claude Code が会話に差し込む添付（リマインダー・スキル一覧・編集したファイルの抜粋など）',
  'スキル・通知など': 'スキルの手順の展開・タスクの通知・他のセッションからのメッセージなど、人が打っていない指示',
  人の指示: '人が打った指示',
  圧縮の要約: '自動コンパクトで作られた要約',
  サブエージェントの報告: 'Agent ツールの結果（サブエージェントの最終報告）',
  'その他（推定できない分）': '応答の間に増えた量のうち、その間に書かれた行が無く割り当てられなかった分',
};

export function breakdownTitle(key) {
  if (BREAKDOWN_TITLES[key]) return BREAKDOWN_TITLES[key];
  if (key.startsWith('MCP: ')) return `MCP サーバー ${key.slice(5)} のツールの結果`;
  return `${key.replace(/^ツールの結果: /, '')} の結果`;
}
