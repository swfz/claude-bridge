import { projectOf } from './calendar.js';
import { shortModelName } from './modelLabel.js';
import { TOOL_FAMILY_LABELS, inPeriod, matchesSlice } from './analytics.js';

// Analytics の「長く走れたセッションの特徴」。期間内の一番長い連続稼働でセッションを並べ、上位 20% とそれ以外の
// 特徴（最初の指示・スキル・サブエージェント・ツール・advisor・モデル・プロジェクト・コンテキスト・圧縮）を比べる

export const TOP_SHARE = 0.2;
// これより少ないと 2 群の差が偶然に左右されるので比べない
export const MIN_SESSIONS = 10;
// スキル・モデル・プロジェクトは、これより少ないセッションにしか出ないものを外す（1 件だけのものが上に来ないように）
export const MIN_CATEGORY_SESSIONS = 3;
// 種類ごとに出す値の数（スキル・モデル・プロジェクトのそれぞれ）
const CATEGORY_ROWS = 3;
// ツールの構成として比べる種類（調査・編集・Bash・MCP）
const TOOL_SHARE_FAMILIES = [0, 1, 2, 3];

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const mean = (values) => (values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length);
const ratio = (part, whole) => (whole > 0 ? part / whole : null);

// 一番トークンの多いモデル（advisor の分は除く）
function mainModel(models) {
  let best = null;
  for (const [model, tokens] of Object.entries(models)) {
    if (model.endsWith('|advisor')) continue;
    if (!best || tokens > best[1] || (tokens === best[1] && model < best[0])) best = [model, tokens];
  }
  return best ? shortModelName(best[0]) : null;
}

// 期間に指示のあるセッションごとの特徴。「すべて」では claude -p を混ぜない（人が間に入らないので長くなりやすい）
export function traitSessions(sessions, { period, slice }) {
  const launch = slice.launch === 'all' ? 'interactive' : slice.launch;
  const rows = [];
  for (const session of sessions || []) {
    if (!matchesSlice(session, { ...slice, launch })) continue;
    let maxStretch = 0;
    let turns = 0;
    let activeMs = 0;
    const context = [0, 0];
    let compactions = 0;
    let advisorCalls = 0;
    const agents = [0, 0];
    const tools = TOOL_FAMILY_LABELS.map(() => 0);
    const skills = new Set();
    const models = {};
    for (const [date, day] of Object.entries(session.days)) {
      if (!inPeriod(date, period)) continue;
      turns += day.stretches.length;
      for (const ms of day.stretches) maxStretch = Math.max(maxStretch, ms);
      activeMs += day.activeMs;
      // 古いキャッシュ・テストのモックには無い
      context[0] += day.context?.[0] || 0;
      context[1] += day.context?.[1] || 0;
      compactions += day.compactions || 0;
      advisorCalls += day.advisorCalls || 0;
      agents[0] += day.agents?.[0] || 0;
      agents[1] += day.agents?.[1] || 0;
      (day.tools || []).forEach((count, i) => (tools[i] += count));
      for (const name of Object.keys(day.skills || {})) skills.add(name);
      for (const [model, tokens] of Object.entries(day.models || {})) models[model] = (models[model] || 0) + tokens;
    }
    if (turns === 0) continue;
    const [firstLength, firstChecklist] = session.firstPrompt || [];
    rows.push({
      sessionId: session.sessionId,
      projectDir: session.projectDir,
      cwd: session.cwd,
      title: session.title || '',
      project: projectOf(session),
      maxStretch,
      turns,
      activeMs,
      context: ratio(context[0], context[1]),
      compactions,
      advisorCalls,
      agents: agents[0],
      background: agents[1],
      tools,
      skills: [...skills].sort(),
      model: mainModel(models),
      firstLength: session.firstPrompt ? firstLength : null,
      firstChecklist: session.firstPrompt ? !!firstChecklist : null,
    });
  }
  return rows.sort((a, b) => b.maxStretch - a.maxStretch || a.sessionId.localeCompare(b.sessionId));
}

// 上位 20%（切り上げ）とそれ以外。少なすぎるときは null
export function splitLongRun(rows) {
  if (rows.length < MIN_SESSIONS) return null;
  const count = Math.ceil(rows.length * TOP_SHARE);
  return { top: rows.slice(0, count), rest: rows.slice(count), thresholdMs: rows[count - 1].maxStretch };
}

const known = (rows, key) => rows.map((row) => row[key]).filter((v) => v !== null && v !== undefined);
const shareOf = (rows, test) => ratio(rows.filter(test).length, rows.length);

// 群の値。kind は表示の形（share: 割合・count: 平均回数・chars: 文字数・tokens: トークン）
const METRICS = [
  {
    key: 'firstLength',
    label: '最初の指示の長さ（中央値）',
    kind: 'chars',
    of: (rows) => median(known(rows, 'firstLength')),
  },
  {
    key: 'firstChecklist',
    label: '最初の指示に手順・終わりの条件がある',
    kind: 'share',
    of: (rows) => {
      const withPrompt = rows.filter((row) => row.firstChecklist !== null);
      return shareOf(withPrompt, (row) => row.firstChecklist);
    },
  },
  {
    key: 'skillUse',
    label: 'スキルを使った',
    kind: 'share',
    of: (rows) => shareOf(rows, (row) => row.skills.length > 0),
  },
  { key: 'agents', label: 'サブエージェントの起動（平均）', kind: 'count', of: (rows) => mean(known(rows, 'agents')) },
  {
    key: 'background',
    label: 'サブエージェントのうち背景',
    kind: 'share',
    of: (rows) =>
      ratio(
        rows.reduce((sum, row) => sum + row.background, 0),
        rows.reduce((sum, row) => sum + row.agents, 0),
      ),
  },
  ...TOOL_SHARE_FAMILIES.map((family) => ({
    key: `tool-${family}`,
    label: `ツールのうち${TOOL_FAMILY_LABELS[family]}`,
    kind: 'share',
    of: (rows) =>
      ratio(
        rows.reduce((sum, row) => sum + row.tools[family], 0),
        rows.reduce((sum, row) => sum + row.tools.reduce((a, b) => a + b, 0), 0),
      ),
  })),
  {
    key: 'advisorCalls',
    label: 'advisor の回数（平均）',
    kind: 'count',
    of: (rows) => mean(known(rows, 'advisorCalls')),
  },
  { key: 'context', label: '平均コンテキスト（中央値）', kind: 'tokens', of: (rows) => median(known(rows, 'context')) },
  { key: 'compactions', label: '圧縮の回数（平均）', kind: 'count', of: (rows) => mean(known(rows, 'compactions')) },
];

// スキル・モデル・プロジェクトは「その値を持つセッションの割合」で比べる
const CATEGORIES = [
  { key: 'skill', label: 'スキル', valuesOf: (row) => row.skills },
  { key: 'model', label: 'モデル', valuesOf: (row) => (row.model ? [row.model] : []) },
  { key: 'project', label: 'プロジェクト', valuesOf: (row) => [row.project] },
];

// 差の大きさ。割合は差そのもの、量は大きい方との比（どちらも 0〜1）
export function differenceScore(kind, top, rest) {
  if (top === null || rest === null) return 0;
  if (kind === 'share') return Math.abs(top - rest);
  const larger = Math.max(Math.abs(top), Math.abs(rest));
  return larger > 0 ? Math.abs(top - rest) / larger : 0;
}

function categoryRows(top, rest) {
  const rows = [];
  for (const category of CATEGORIES) {
    const counts = new Map();
    for (const row of [...top, ...rest]) {
      for (const value of category.valuesOf(row)) counts.set(value, (counts.get(value) || 0) + 1);
    }
    const candidates = [];
    for (const [value, count] of counts) {
      if (count < MIN_CATEGORY_SESSIONS) continue;
      const has = (row) => category.valuesOf(row).includes(value);
      const topShare = shareOf(top, has);
      const restShare = shareOf(rest, has);
      candidates.push({
        key: `${category.key}:${value}`,
        label: `${category.label}: ${value}`,
        kind: 'share',
        top: topShare,
        rest: restShare,
        score: differenceScore('share', topShare, restShare),
      });
    }
    candidates.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
    rows.push(...candidates.slice(0, CATEGORY_ROWS));
  }
  return rows;
}

// 差の大きい順。同じ差なら名前順（並びを毎回同じにする）
export function compareTraits({ top, rest }) {
  const rows = METRICS.map((metric) => {
    const topValue = metric.of(top);
    const restValue = metric.of(rest);
    return {
      key: metric.key,
      label: metric.label,
      kind: metric.kind,
      top: topValue,
      rest: restValue,
      score: differenceScore(metric.kind, topValue, restValue),
    };
  });
  return [...rows, ...categoryRows(top, rest)].sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

// 散布図の点。横がターン数、縦が平均コンテキスト、大きさが AI 稼働。コンテキストの記録が無いものは出せない
export function scatterPoints(rows, topIds) {
  return rows
    .filter((row) => row.context !== null)
    .map((row) => ({
      sessionId: row.sessionId,
      projectDir: row.projectDir,
      cwd: row.cwd,
      title: row.title,
      project: row.project,
      turns: row.turns,
      context: row.context,
      activeMs: row.activeMs,
      maxStretch: row.maxStretch,
      top: topIds.has(row.sessionId),
    }));
}
