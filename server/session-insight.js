import { readdirSync } from 'fs';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { CLAUDE_PROJECTS_DIR, extractContextUsage } from './jsonl-utils.js';
import { turnPrompt } from './session-turns.js';
import { listSubagentTasks } from './subagent-tasks.js';

// セッション詳細の「サブエージェント」「コンテキスト」タブのデータ。パネルで開いたときにだけ、
// そのセッションの JSONL（本体とサブエージェント）を全文読む。

const AGENT_TOOLS = new Set(['Agent', 'Task']);
// 推移は点が多いと重いので、間引いてこの数までにする（最後の点は必ず残す）
const TREND_POINTS = 300;
// 画像はテキストの長さで量れないので、1 枚をこの文字数とみなして重みに入れる
const IMAGE_WEIGHT = 2000;

function parseRecords(text) {
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // 書きかけ・壊れた行は無視
    }
  }
  return records;
}

// 1 つの応答は content ブロックごとに複数行へ分かれ、同じ usage が書かれる。応答の単位はこのキー
const requestKeyOf = (record) => record.requestId || record.message?.id || null;

// 内容の重み（文字数）。tool_result の中身・画像も数える。署名や base64 を含む JSON の長さは使わない
function weightOf(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (block?.type === 'text') total += block.text?.length || 0;
    else if (block?.type === 'image') total += IMAGE_WEIGHT;
    else if (block?.type === 'tool_result') total += weightOf(block.content);
  }
  return total;
}

// ツールの結果の分類。MCP はサーバーごと、サブエージェントの報告は 1 つにまとめる
export function toolResultCategory(name) {
  if (!name) return 'ツールの結果（不明）';
  if (AGENT_TOOLS.has(name)) return 'サブエージェントの報告';
  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length);
    const at = rest.lastIndexOf('__');
    return `MCP: ${at > 0 ? rest.slice(0, at) : rest}`;
  }
  return `ツールの結果: ${name}`;
}

// 添付（attachment の行）のうち、モデルに渡る本文に当たる項目。システムプロンプトの控え（prompt_snapshot）・
// 遅延ツールの記録・フックの実行記録など、会話に入らない記録も同じ行の形で書かれるので、JSON 全体の長さは使わない
const ATTACHMENT_TEXT_FIELDS = [
  'content',
  'text',
  'snippet',
  'addedLines',
  'addedBlocks',
  'context',
  'prompt',
  'turnReminder',
];

function attachmentWeight(attachment) {
  if (!attachment || typeof attachment !== 'object') return 0;
  let total = 0;
  for (const field of ATTACHMENT_TEXT_FIELDS) {
    const value = attachment[field];
    if (typeof value === 'string') total += value.length;
    else if (Array.isArray(value))
      total += value.reduce((sum, item) => sum + (typeof item === 'string' ? item.length : 0), 0);
  }
  return total;
}

// 応答と応答の間に会話へ足された行の分類と重み
function gapItems(record, toolNames) {
  if (record.type === 'attachment') return [['添付・リマインダー', attachmentWeight(record.attachment)]];
  if (record.type !== 'user') return [];
  const content = record.message?.content;
  const results = Array.isArray(content) ? content.filter((block) => block?.type === 'tool_result') : [];
  if (results.length > 0) {
    return results.map((block) => [toolResultCategory(toolNames.get(block.tool_use_id)), weightOf(block.content)]);
  }
  if (record.isCompactSummary) return [['圧縮の要約', weightOf(content)]];
  if (turnPrompt(record)) return [['人の指示', weightOf(content)]];
  return [['スキル・通知など', weightOf(content)]];
}

// 増分を、その間に足された行へ重みの比で配る。重みが無ければ catchAll に入れる
function distribute(categories, gap, tokens, catchAll) {
  if (tokens <= 0) return;
  const total = [...gap.values()].reduce((a, b) => a + b, 0);
  if (total <= 0) {
    categories.set(catchAll, (categories.get(catchAll) || 0) + tokens);
    return;
  }
  for (const [key, weight] of gap) categories.set(key, (categories.get(key) || 0) + (tokens * weight) / total);
}

const BASE = '固定部分';
const OUTPUT = 'Claude の応答';
const UNKNOWN = 'その他（推定できない分）';

// 本体の JSONL から、今のコンテキストの量・推移・内訳を出す。
// 内訳は、応答ごとのコンテキスト量（input + cache_read + cache_creation）が
//   今回 = 前回 + 前回の出力 + その間に会話へ足された分
// で増えることを使い、増分をその間に足された行（ツールの結果・人の指示・添付など）へ、行の文字数の比で配る。
// 文字数とトークンの比はセッションによって 0.8〜1.4 倍とばらつくので、比は同じ区間の中でだけ使う。
// 固定部分（システムプロンプト・ツール定義など）は会話に書かれないので、区切り（最初の応答・コンパクト直後の
// 応答）の量から見積もる（下の candidates）。
// 自動コンパクト（compact_boundary）の後は数え直し、圧縮後最初の応答の量から固定部分を引いた分を要約に入れる。
// 一時的に跳ね上がる応答のキー。前後の応答の 1.5 倍を超え、次の応答で元に戻るもの（実測で、窓を超える
// 約 2 倍の値が 1 回だけ書かれることがある）。そのまま数えると、増分の割り当てが大きく狂う
export function spikeKeys(records) {
  const points = [];
  const seen = new Set();
  for (const record of records) {
    if (record.forkedFrom || record.type !== 'assistant') continue;
    const key = requestKeyOf(record);
    const usage = extractContextUsage(record);
    if (!usage || (key && seen.has(key))) continue;
    if (key) seen.add(key);
    points.push([key, usage.contextTokens]);
  }
  const spikes = new Set();
  for (let i = 1; i < points.length - 1; i++) {
    const [key, tokens] = points[i];
    if (key && tokens > points[i - 1][1] * 1.5 && tokens > points[i + 1][1] * 1.5) spikes.add(key);
  }
  return spikes;
}

export function buildContext(records) {
  const spikes = spikeKeys(records);
  const toolNames = new Map();
  const trend = [];
  let categories = new Map();
  // 区切り（最初の応答・コンパクト直後の応答）ごとの量と、その直前に足された行の重み
  const starts = [];
  // このセッションの 1 重みあたりのトークン（増分を配った区間の合計から）。固定部分の見積もりに使う
  let ratioTokens = 0;
  let ratioWeight = 0;
  let gap = new Map();
  let last = null; // 直前の応答 { key, usage, outputTokens }
  let segmentStarted = false;
  let compactions = 0;
  let current = null;

  const closeRequest = () => {
    if (!last) return;
    categories.set(OUTPUT, (categories.get(OUTPUT) || 0) + last.outputTokens);
  };

  for (const record of records) {
    if (record.forkedFrom) continue;
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      compactions += 1;
      categories = new Map();
      gap = new Map();
      last = null;
      segmentStarted = false;
      continue;
    }
    if (record.type === 'assistant') {
      const key = requestKeyOf(record);
      for (const block of record.message?.content || []) {
        if (block?.type === 'tool_use' && block.id) toolNames.set(block.id, block.name);
      }
      const usage = extractContextUsage(record);
      if (!usage || spikes.has(key)) continue;
      // 同じ応答の続きの行。出力は最後の行が最終値なので、大きい方を取る
      if (last && key && last.key === key) {
        last.outputTokens = Math.max(last.outputTokens, usage.outputTokens);
        continue;
      }
      const ms = Date.parse(record.timestamp);
      if (!Number.isNaN(ms)) trend.push([ms, usage.contextTokens, usage.contextWindow]);
      current = usage;
      if (!segmentStarted) {
        segmentStarted = true;
        starts.push({ tokens: usage.contextTokens, gap, compacted: compactions > 0 });
      } else {
        closeRequest();
        const delta = usage.contextTokens - (last.usage.contextTokens + last.outputTokens);
        const weight = [...gap.values()].reduce((sum, w) => sum + w, 0);
        if (delta > 0 && weight > 0) {
          ratioTokens += delta;
          ratioWeight += weight;
        }
        distribute(categories, gap, delta, UNKNOWN);
      }
      gap = new Map();
      last = { key, usage, outputTokens: usage.outputTokens };
      continue;
    }
    for (const [category, weight] of gapItems(record, toolNames)) {
      gap.set(category, (gap.get(category) || 0) + weight);
    }
  }

  if (!current) return null;
  // 固定部分の見積もり。最初の応答の量をそのまま使うと、前の会話を引き継いで始まったセッション（最初から
  // 窓いっぱいなど）で全部が固定部分になる。各区切りの量から、直前に足された分（重み × このセッションの比）を
  // 引いた値の最小を使う。足された分の見積もりが区切りの量以上になるもの（比が当てにならない）は使わない
  const ratio = ratioWeight > 0 ? ratioTokens / ratioWeight : 0;
  const candidates = starts
    .map(({ tokens, gap: before }) => tokens - [...before.values()].reduce((sum, w) => sum + w, 0) * ratio)
    .filter((tokens) => tokens > 0);
  const base = Math.round(candidates.length > 0 ? Math.min(...candidates) : Math.min(...starts.map((s) => s.tokens)));
  // 最後の区切りの量のうち固定部分を超えた分は、その直前に足された行へ配る（コンパクトの後なら残りは要約）
  const lastStart = starts.at(-1);
  distribute(categories, lastStart.gap, lastStart.tokens - base, lastStart.compacted ? '圧縮の要約' : UNKNOWN);
  return {
    current,
    compactions,
    trend: sampleTrend(trend),
    breakdown: reconcile(base, categories, current.contextTokens),
  };
}

// 内訳の合計を今の実測に合わせる。足りなければ「その他」、超えていれば（コンパクト以外で量が減ったなど）
// 固定部分以外を同じ比率で縮める。固定部分を先頭に、残りは多い順
export function reconcile(base, categories, total) {
  const items = [...categories].filter(([, tokens]) => tokens > 0);
  const sum = items.reduce((acc, [, tokens]) => acc + tokens, 0);
  const room = Math.max(0, total - base);
  let rows = items;
  if (sum > room) {
    const scale = sum > 0 ? room / sum : 0;
    rows = items.map(([key, tokens]) => [key, tokens * scale]);
  } else if (room - sum >= 1) {
    rows = [...items, [UNKNOWN, room - sum]];
  }
  const merged = new Map();
  for (const [key, tokens] of rows) merged.set(key, (merged.get(key) || 0) + tokens);
  const sorted = [...merged]
    .map(([key, tokens]) => ({ key, tokens: Math.round(tokens) }))
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  return [{ key: BASE, tokens: Math.min(base, total) }, ...sorted];
}

function sampleTrend(points) {
  if (points.length <= TREND_POINTS) return points;
  const step = points.length / TREND_POINTS;
  const sampled = [];
  for (let i = 0; i < TREND_POINTS - 1; i++) sampled.push(points[Math.floor(i * step)]);
  sampled.push(points[points.length - 1]);
  return sampled;
}

// サブエージェント 1 つ分の稼働の区間・モデル・応答の回数・コンテキストの平均と最大
export function summarizeAgent(records) {
  let startMs = null;
  let endMs = null;
  const models = new Map();
  // 応答ごとの usage（同じ応答の続きの行は、出力の大きい方＝最後の値を残す）
  const requests = new Map();
  const tools = new Map();
  let toolErrors = 0;
  let sum = 0;
  let max = 0;
  let turns = 0;
  for (const record of records) {
    if (record.type !== 'user' && record.type !== 'assistant') continue;
    const ms = Date.parse(record.timestamp);
    if (!Number.isNaN(ms)) {
      startMs = startMs === null ? ms : Math.min(startMs, ms);
      endMs = endMs === null ? ms : Math.max(endMs, ms);
    }
    const content = Array.isArray(record.message?.content) ? record.message.content : [];
    for (const block of content) {
      if (record.type === 'assistant' && block?.type === 'tool_use' && block.name) {
        tools.set(block.name, (tools.get(block.name) || 0) + 1);
      }
      if (record.type === 'user' && block?.type === 'tool_result' && block.is_error === true) toolErrors += 1;
    }
    const usage = extractContextUsage(record);
    if (!usage) continue;
    const key = requestKeyOf(record) || `line-${requests.size}`;
    const seenUsage = requests.get(key);
    if (seenUsage) {
      if (usage.outputTokens > seenUsage.outputTokens) requests.set(key, usage);
      continue;
    }
    requests.set(key, usage);
    turns += 1;
    const pct = usage.contextTokens / usage.contextWindow;
    sum += pct;
    max = Math.max(max, pct);
    if (usage.model) models.set(usage.model, (models.get(usage.model) || 0) + 1);
  }
  const model = [...models].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const tokens = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 };
  for (const usage of requests.values()) {
    tokens.input += usage.inputTokens;
    tokens.cacheRead += usage.cacheReadTokens;
    tokens.cacheCreation += usage.cacheCreationTokens;
    tokens.output += usage.outputTokens;
  }
  return {
    startMs,
    endMs,
    model,
    turns,
    tokens,
    tools: [...tools].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    toolErrors,
    avgContextPct: turns > 0 ? Math.round((sum / turns) * 100) : null,
    maxContextPct: turns > 0 ? Math.round(max * 100) : null,
  };
}

async function readRecords(path) {
  try {
    return parseRecords(await readFile(path, 'utf-8'));
  } catch {
    return [];
  }
}

// 前景か背景か。Agent ツールの結果（toolUseResult）の isAsync が正（背景は true、前景の結果には書かれない）。
// 結果がまだ無い（実行中の前景）ものは、呼び出しの run_in_background で補う。どちらも無ければ null
export function collectLaunchModes(recordSets) {
  const byAgent = new Map();
  const byToolUse = new Map();
  for (const records of recordSets) {
    for (const record of records) {
      const result = record.toolUseResult;
      if (result && typeof result === 'object' && typeof result.agentId === 'string') {
        byAgent.set(result.agentId, result.isAsync === true);
      }
      if (record.type !== 'assistant') continue;
      for (const block of record.message?.content || []) {
        if (block?.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task') && block.id) {
          byToolUse.set(block.id, block.input?.run_in_background === true);
        }
      }
    }
  }
  return (agentId, toolUseId) => {
    if (byAgent.has(agentId)) return byAgent.get(agentId);
    if (toolUseId && byToolUse.has(toolUseId)) return byToolUse.get(toolUseId);
    return null;
  };
}

// projectDir と sessionId は呼び出し側（index.js）で検証済み
export async function readSessionInsight({ projectDir, sessionId, projectsDir = CLAUDE_PROJECTS_DIR }) {
  const records = await readRecords(join(projectsDir, projectDir, `${sessionId}.jsonl`));
  const tasks = await listSubagentTasks({ projectDir, claudeSessionId: sessionId, projectsDir });
  const dir = join(projectsDir, projectDir, sessionId, 'subagents');
  let files = [];
  try {
    files = readdirSync(dir);
  } catch {
    // サブエージェントを起こしていない
  }
  const agentRecords = new Map();
  for (const task of tasks) {
    const file = `agent-${task.agentId}.jsonl`;
    agentRecords.set(task.agentId, files.includes(file) ? await readRecords(join(dir, file)) : []);
  }
  // 入れ子のサブエージェントは、親のサブエージェントの JSONL に呼び出しと結果が書かれる
  const launchModeOf = collectLaunchModes([records, ...agentRecords.values()]);
  const subagents = tasks.map((task) => ({
    agentId: task.agentId,
    agentType: task.agentType,
    description: task.description,
    status: task.status,
    parentAgentId: task.parentAgentId,
    background: launchModeOf(task.agentId, task.toolUseId),
    ...summarizeAgent(agentRecords.get(task.agentId)),
  }));
  subagents.sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity));
  return { subagents, context: buildContext(records) };
}
