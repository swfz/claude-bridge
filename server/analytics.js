import { createReadStream, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { basename, dirname, join, relative, sep } from 'path';
import {
  CLAUDE_PROJECTS_DIR,
  extractTextContent,
  injectedSenderOf,
  parseSlashCommand,
  parseTaskNotifications,
  skillNameOf,
} from './jsonl-utils.js';
import { approvalKindOf, askKindOf } from './approvals.js';
import { EDIT_TOOLS, RESEARCH_TOOLS, collectJsonlFiles, getSessionActiveMs, localDateKey } from './activity-heatmap.js';
import { parseCommitSubjects, turnPrompt } from './session-turns.js';
import { snippetText, userPrompt } from './session-summary.js';
import { displaySessionName } from './child-name.js';
import { addSkillCost, emptySkillContext, trackSkillContext } from './skill-cost.js';
import { DATA_DIR } from './storage.js';

// Analytics 画面の集計。「1 回の指示で Claude がどれだけ走れたか」（連続稼働時間）を軸に、
// 週ごとの成果（PR・コミット）とモデル別のトークンを JSONL から出す。
//
// activity-heatmap.js と同じくファイル単位でキャッシュして追記分だけ読み足すが、キャッシュは分ける
// （あちらの版を上げると、ホームの集計まで全ファイルの再走査になる）。

// 2: turn_duration の無いターンも end_turn で終わったとみなす
// 3: 承認だけの返事とスキルの利用を足す
// 4: セッションのタイトルを足す
// 5: MCP ツールの呼び出しを足す
// 6: ツールの種類別の回数を足す
// 7: 人が介入するまでの区間（runs）を足す
// 8: 長く走れたセッションの特徴（コンテキスト・圧縮・advisor・サブエージェント・最初の指示）を足す
// 9: スキルの常駐（一覧）と実行（本文）の推定トークンを足す
// 10: スキル呼び出し後のコストと本文の滞留を足す
const CACHE_VERSION = 10;
const CACHE_FILE = join(DATA_DIR, 'analytics.json');
// 「長く任せられた」とみなす連続稼働時間
export const LONG_TURN_MS = 15 * 60 * 1000;
// レコードの間隔を稼働とみなす上限。Bash の上限（10 分）に合わせる。PC のスリープや、判定の記録の無い
// 古いログの許可待ちで膨らむのを防ぐ。前景のサブエージェントを待っている間は長くて当然なので上限をかけない
export const MAX_GAP_MS = 10 * 60 * 1000;
const LONG_TURNS_MAX = 1000;
const PROMPT_MAX = 120;
const TITLE_MAX = 100;
const MAX_PENDING_TOOLS = 200;
// 人の回答を待つツール。待ち時間は稼働に数えない
const WAIT_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);
// 区間（人が触れるまで Claude が動き続けた間）の終わり方。runs には添字で持つ。
//   permission … 人がツールを許可・拒否した（permissionDecision.source が user で始まる）
//   question   … 質問（AskUserQuestion / ExitPlanMode）に答えた
//   approval   … 承認だけの返事（approvals.js）を送った
//   interrupt  … 人が止めた（[Request interrupted by user…]）
//   done       … 応答を終え、次の普通の指示が来た（進行中の指示もここに入れる）。介入ではない
export const RUN_ENDS = ['permission', 'question', 'approval', 'interrupt', 'done'];
const RUN_END = Object.fromEntries(RUN_ENDS.map((kind, i) => [kind, i]));
const INTERRUPT_PREFIX = '[Request interrupted by user';

// 最初の指示に作業の手順や終わりの条件が書いてあるか。チェックボックス・番号付きの手順（2 行以上）・見出し語で見る
const CHECKLIST_PATTERN = /^\s*[-*]\s+\[[ xX]\]/m;
const NUMBERED_STEPS_PATTERN = /^\s*\d+[.)]\s+\S[\s\S]*^\s*\d+[.)]\s+\S/m;
const CRITERIA_PATTERN = /受け入れ条件|完了条件|終了条件|確認観点|チェック項目|acceptance criteria|definition of done/i;

export function hasChecklist(text) {
  return CHECKLIST_PATTERN.test(text) || NUMBERED_STEPS_PATTERN.test(text) || CRITERIA_PATTERN.test(text);
}

// JSON.parse する行を絞る（添付や api-request の行は大きいのに使わない）
const LINE_MARKERS = [
  '"type":"assistant"',
  '"type":"user"',
  '"type":"system"',
  '"type":"pr-link"',
  '"type":"ai-title"',
  '"type":"custom-title"',
  // 添付のうちスキルの一覧と、圧縮の後に呼び出し済みのスキルの本文を載せ直したものだけ読む（skill-cost.js・スキル呼び出し後のコスト）
  '"skill_listing"',
  '"invoked_skills"',
];
// 本文の量を測れないとき（セッションの最初の応答・圧縮の直後）は 1 文字 = 1 トークンとみなす。
// 測れたときも、間に足された添付などで膨らむので、本文の文字数のこの倍までに抑える
// （1 トークンあたりの文字数はセッションで 0.8〜1.4。docs/home.md のコンテキストの推定）
const BODY_TOKENS_PER_CHAR = 1.25;

export function emptyEntry() {
  return {
    offset: 0,
    cwd: null,
    headless: null,
    // タイトルの候補: `/rename` の名前・自動のタイトル・最初の指示（どちらも無いときだけ使う）
    titles: { custom: '', ai: '', first: '' },
    // 確定した指示: [開始 ms, 連続稼働 ms, 指示の冒頭（長いものだけ）]。承認だけの返事なら
    // [種類, 返すまでの ms（Claude が待っていなければ null）] が続く
    turns: [],
    // 進行中の指示: { start, active, last, ended, responded, prompt }
    open: null,
    // 直前の応答が何の確認を求めていたか（approvals.js）
    askKind: null,
    // 打たれたコマンドの名前。直後に SKILL.md が展開されたらスキルとして数える
    command: null,
    // スキルの利用: [ms, 名前, 人が打ったなら 1・Claude が呼んだなら 0]
    skills: [],
    // MCP ツールの呼び出し: [ms, ツール名（mcp__<サーバー>__<ツール>）]
    mcp: [],
    // スキル呼び出し後のコスト（本体の JSONL だけ）。1 回ごとに、次の人の指示か次のスキル呼び出しまでを数える:
    // { ms, name, human, end, active0, activeMs, tokens, output, tools, chars, body, stay, resident }
    // body は本文のトークン数（測れた値か文字数）、stay は本文を載せて送ったリクエスト数、resident はその間に載っていた本文の累計
    skillRuns: [],
    // 数えている途中の skillRuns の添字
    runAt: null,
    // 本文がコンテキストに載っている skillRuns: [添字, 載っている量の上限（圧縮後に切って載せ直された分）か null]
    // （圧縮で外れ、載せ直されたら戻る）
    resident: [],
    // 次の応答で本文の量を測る skillRuns の添字
    pendingBody: [],
    // 直前の応答の入力（input + cache_creation + cache_read）と出力。本文の量をコンテキストの増え方から測るため
    lastCtx: null,
    lastOut: 0,
    // このファイルの最初の時刻と、全リクエストの [トークン, 出力]。サブエージェントの分をスキルに足すのに使う
    firstMs: null,
    spend: [0, 0],
    // 人が介入するまでの区間: [終わった ms, 区間の連続稼働 ms, 終わり方（RUN_ENDS の添字）]
    runs: [],
    // 日付 -> ツールの種類別の呼び出し回数（TOOL_FAMILIES の順）
    toolsByDay: {},
    // 長く走れたセッションの特徴。first は最初の指示の [文字数, 手順や条件の有無]（文面は残さない）。
    // days は日付 -> [メインの入力の合計, メインのリクエスト数, 圧縮の回数, advisor の回数, サブエージェントの起動数, うちバックグラウンド]
    traits: { first: null, days: {} },
    // 結果待ちのツール: id -> { wait, agent, commits }
    tools: {},
    // 日付 -> モデル -> トークン。advisor の分は「<モデル>|advisor」
    tokens: {},
    lastUsageKey: null,
    commits: [],
    prs: {},
    // 今の会話に載っているスキルの一覧（listings のキー）と本文（skill-cost.js）
    skillCtx: emptySkillContext(),
    // 日付 -> { listing: { 一覧のキー: リクエスト数 }, exec: { スキル名: [推定トークン, リクエスト数] } }
    skillCost: {},
  };
}

function closeTurn(entry, end = RUN_END.done) {
  const turn = toTurn(entry.open);
  if (turn) entry.turns.push(turn);
  closeRun(entry, entry.open?.last, end);
  entry.open = null;
}

// 前の介入の後に Claude が応答していれば、そこまでを 1 区間として確定する。応答が無ければ
// （拒否の直後に書かれる中断の印など、同じ介入の続き）数えない
function closeRun(entry, ms, end) {
  const { open } = entry;
  if (!open?.runResponded) return;
  entry.runs.push([ms, open.run, end]);
  open.run = 0;
  open.runResponded = false;
}

// 進行中の区間（まだ介入されていない）。終わり方は done として扱う
export function openRun(open) {
  return open?.runResponded ? [open.last, open.run, RUN_END.done] : null;
}

// 応答の無かった指示（/clear など）は数えない。指示の文面は一覧に出す長いものだけ残す
function toTurn(open) {
  if (!open?.responded) return null;
  const turn = [open.start, open.active, open.active >= LONG_TURN_MS ? open.prompt : ''];
  return open.approval ? [...turn, open.approval] : turn;
}

// ターンが終わった後に Claude を起こしたのがサブエージェントの報告なら、その間も任せた作業は進んでいた。
// シェルの終了・スケジュールなどで起きたときは、動いていたとは限らないので数えない
function isSubagentReport(record) {
  const kind = injectedSenderOf(record)?.kind;
  if (kind === 'subagent') return true;
  if (kind !== 'task-notification') return false;
  return (parseTaskNotifications(extractTextContent(record.message)) || []).some((task) => task.tokens !== null);
}

// 直前のレコードからこのレコードまでの間隔を、進行中の指示の稼働に足す
function advance(entry, ms, record, results) {
  const { open } = entry;
  const gap = Math.max(0, ms - open.last);
  open.last += gap;
  // 同じ応答の続きの行（1 つの応答はブロックごとに複数行に分かれる）は、終了後の待ちではない
  const sameReply = record.type === 'assistant' && !!record.message?.id && record.message.id === open.lastReplyId;
  open.lastReplyId = record.type === 'assistant' ? record.message?.id : null;
  if (open.ended && !sameReply) {
    open.ended = false;
    if (isSubagentReport(record)) {
      open.active += gap;
      open.run += gap;
    }
    return;
  }
  // 人の回答・許可を待っていた間隔
  const waited =
    results.some((tool) => tool.wait) || String(record.permissionDecision?.source || '').startsWith('user');
  if (waited) return;
  const agentRunning = Object.values(entry.tools).some((tool) => tool.agent);
  const added = agentRunning ? gap : Math.min(gap, MAX_GAP_MS);
  open.active += added;
  open.run += added;
}

function addTokens(entry, date, model, usage) {
  const total =
    (usage.input_tokens || 0) +
    (usage.output_tokens || 0) +
    (usage.cache_creation_input_tokens || 0) +
    (usage.cache_read_input_tokens || 0);
  if (!total) return;
  const day = (entry.tokens[date] ||= {});
  day[model] = (day[model] || 0) + total;
}

const tokensOf = (usage) =>
  (usage.input_tokens || 0) +
  (usage.output_tokens || 0) +
  (usage.cache_creation_input_tokens || 0) +
  (usage.cache_read_input_tokens || 0);
const emptyTraitDay = () => [0, 0, 0, 0, 0, 0];
const traitDayOf = (entry, ms) => (entry.traits.days[localDateKey(new Date(ms))] ||= emptyTraitDay());

function countUsage(entry, record, ms, sub) {
  const { usage, model, id } = record.message || {};
  if (!usage || !model || model === '<synthetic>') return;
  // 1 つの応答は content ブロックごとに複数行へ分かれ、同じ usage が書かれる
  const key = id ? `${id}:${record.requestId || ''}` : null;
  if (key && key === entry.lastUsageKey) return;
  entry.lastUsageKey = key;
  const date = localDateKey(new Date(ms));
  addTokens(entry, date, model, usage);
  let total = tokensOf(usage);
  addSkillCost(entry, date);
  const traits = traitDayOf(entry, ms);
  // 平均コンテキストはメインだけで見る（サブエージェントは別の会話）
  if (!sub) {
    traits[0] +=
      (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    traits[1] += 1;
  }
  // advisor の分は最上位の usage に含まれず、iterations にだけ書かれる
  for (const iteration of usage.iterations || []) {
    if (iteration?.type !== 'advisor_message') continue;
    addTokens(entry, date, `${iteration.model || '?'}|advisor`, iteration);
    traits[3] += 1;
    total += tokensOf(iteration);
  }
  const output = usage.output_tokens || 0;
  entry.spend[0] += total;
  entry.spend[1] += output;
  if (!sub) countSkillRequest(entry, usage, total, output);
}

// 本体のリクエスト 1 回を、数えている途中のスキルと、本文が載っているスキルに足す
function countSkillRequest(entry, usage, total, output) {
  const context =
    (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  // 本文の量は「今回の入力 − 前回の入力 − 前回の出力」（その間に足された分）。測れなければ文字数
  for (const index of entry.pendingBody) {
    const run = entry.skillRuns[index];
    const cap = Math.ceil(run.chars * BODY_TOKENS_PER_CHAR);
    run.body = entry.lastCtx === null ? run.chars : Math.min(cap, Math.max(0, context - entry.lastCtx - entry.lastOut));
  }
  entry.pendingBody = [];
  for (const [index, cap] of entry.resident) {
    const run = entry.skillRuns[index];
    run.stay += 1;
    run.resident += Math.min(run.body ?? 0, cap ?? Infinity);
  }
  const run = entry.runAt === null ? null : entry.skillRuns[entry.runAt];
  if (run) {
    run.tokens += total;
    run.output += output;
  }
  entry.lastCtx = context;
  entry.lastOut = output;
}

// スキル呼び出し後のコストを数え始める。前のスキルの分はここで締める（1 つの指示で続けて呼んだ分を重ねて数えない）
function openSkillRun(entry, ms, name, human) {
  closeSkillRun(entry, ms);
  entry.skillRuns.push({
    ms,
    name,
    human,
    end: null,
    active0: entry.open?.active ?? 0,
    activeMs: null,
    tokens: 0,
    output: 0,
    tools: 0,
    chars: 0,
    body: null,
    stay: 0,
    resident: 0,
  });
  entry.runAt = entry.skillRuns.length - 1;
}

function closeSkillRun(entry, ms) {
  if (entry.runAt === null) return;
  const run = entry.skillRuns[entry.runAt];
  run.end = ms;
  run.activeMs = runActiveMs(run, entry.open);
  entry.runAt = null;
}

// スキルを呼んでからの連続稼働（指示の連続稼働の差）。指示の中でしか数えないので、指示が無ければ 0
const runActiveMs = (run, open) => (open ? Math.max(0, open.active - run.active0) : 0);

// Skill ツールの名前（plugin:skill のこともある）と、本文・添付に書かれた名前が同じスキルか
const sameSkill = (runName, name) => runName === name || runName.split(':').pop() === String(name).split(':').pop();

// 本文を付ける呼び出し。1 つの応答で並列に呼ぶと本文は後からまとめて届くので、まだ本文の無い呼び出しを
// 新しい方から遡って名前で探す。名前が合わなければ数えている途中の呼び出し
function bodyTargetOf(entry, name) {
  for (let i = entry.skillRuns.length - 1; i >= 0 && entry.skillRuns[i].chars === 0; i--) {
    if (sameSkill(entry.skillRuns[i].name, name)) return i;
  }
  return entry.runAt;
}

// 展開されたスキルの本文。人が打ったコマンドなら新しく数え始め、Skill ツールなら呼び出しで始めた分に付ける
function addSkillBody(entry, ms, record, command, name) {
  if (command) openSkillRun(entry, ms, command, 1);
  const index = command ? entry.runAt : bodyTargetOf(entry, name);
  const run = index === null ? null : entry.skillRuns[index];
  if (!run || run.chars > 0) return;
  run.chars = extractTextContent(record.message, 0).length;
  entry.pendingBody.push(index);
  entry.resident.push([index, null]);
}

// 圧縮の後に載せ直されたスキルは、その名前の最後の呼び出しの本文がまた載っているとみなす。
// 長い本文は切って載せ直される（実測で 20,000 文字）ので、載っている量は添付の文字数までに抑える
function restoreResident(entry, skills) {
  for (const skill of Array.isArray(skills) ? skills : []) {
    const name = typeof skill?.name === 'string' ? skill.name.replace(/^\//, '') : '';
    const cap = typeof skill?.content === 'string' ? Math.ceil(skill.content.length * BODY_TOKENS_PER_CHAR) : null;
    for (let i = entry.skillRuns.length - 1; i >= 0; i--) {
      const run = entry.skillRuns[i];
      if (run.chars === 0 || !sameSkill(run.name, name)) continue;
      const resident = entry.resident.find(([index]) => index === i);
      if (resident) resident[1] = cap;
      else entry.resident.push([i, cap]);
      break;
    }
  }
}

// ツールの種類。調査と編集はカレンダーの「調査 / 実装」と同じ分け方
export const TOOL_FAMILIES = ['research', 'edit', 'bash', 'mcp', 'agent', 'other'];

export function toolFamilyOf(name) {
  if (RESEARCH_TOOLS.has(name)) return 0;
  if (EDIT_TOOLS.has(name)) return 1;
  if (name === 'Bash') return 2;
  if (typeof name === 'string' && name.startsWith('mcp__')) return 3;
  if (AGENT_TOOLS.has(name)) return 4;
  return 5;
}

function rememberTool(entry, block) {
  const commits = block.name === 'Bash' ? parseCommitSubjects(block.input?.command).length : 0;
  entry.tools[block.id] = { wait: WAIT_TOOLS.has(block.name), agent: AGENT_TOOLS.has(block.name), commits };
  const ids = Object.keys(entry.tools);
  if (ids.length > MAX_PENDING_TOOLS) delete entry.tools[ids[0]];
}

// ツールの結果・中断の印のレコードが、人の介入にあたるか（RUN_ENDS の添字か null）
function touchOf(record, results) {
  if (extractTextContent(record.message, 0).trim().startsWith(INTERRUPT_PREFIX)) return RUN_END.interrupt;
  if (results.some((tool) => tool.wait)) return RUN_END.question;
  if (String(record.permissionDecision?.source || '').startsWith('user')) return RUN_END.permission;
  return null;
}

const titleText = (text) => snippetText(text).slice(0, TITLE_MAX);

// 1 レコードを集計に足す。sub はサブエージェントの JSONL（先頭の指示は親が渡したタスクなので数えない）。
// listings はスキルの一覧の表（キー -> { スキル名: 推定トークン }）で、ファイルをまたいで共有する
export function accumulateRecord(record, entry, { sub = false, listings = {} } = {}) {
  if (!record) return;
  // 圧縮の後に載せ直されたスキルの本文。スキル呼び出し後のコスト（滞留）に戻す。添付は下の trackSkillContext が読んで返すので先に見る
  if (!sub && !record.forkedFrom && record.type === 'attachment' && record.attachment?.type === 'invoked_skills') {
    restoreResident(entry, record.attachment.skills);
  }
  if (trackSkillContext(entry, record, listings)) return;
  // /branch が複製した行は元のセッションで数える
  if (record.forkedFrom) return;
  if (entry.headless === null && record.entrypoint) entry.headless = String(record.entrypoint).startsWith('sdk');
  if (!entry.cwd && record.cwd) entry.cwd = record.cwd;
  // タイトルの行には timestamp が無い。何度か書かれるので最後のものを使う
  if (record.type === 'custom-title') {
    if (typeof record.customTitle === 'string') entry.titles.custom = titleText(displaySessionName(record.customTitle));
    return;
  }
  if (record.type === 'ai-title') {
    if (typeof record.aiTitle === 'string') entry.titles.ai = titleText(record.aiTitle) || entry.titles.ai;
    return;
  }
  const ms = Date.parse(record.timestamp);
  if (Number.isNaN(ms)) return;
  entry.firstMs ??= ms;

  if (record.type === 'pr-link') {
    if (record.prUrl) entry.prs[record.prUrl] = Math.min(entry.prs[record.prUrl] ?? ms, ms);
    return;
  }
  if (record.type === 'system') {
    if (record.subtype === 'turn_duration' && entry.open) entry.open.ended = true;
    // 圧縮で本文はコンテキストから外れる（載せ直された分は invoked_skills の添付で戻す）。入力の量も測り直す
    if (record.subtype === 'compact_boundary') {
      entry.resident = [];
      entry.lastCtx = null;
    }
    if (record.subtype === 'compact_boundary' && !sub) traitDayOf(entry, ms)[2] += 1;
    return;
  }
  const content = Array.isArray(record.message?.content) ? record.message.content : [];
  if (record.type === 'assistant') {
    if (!sub && entry.open) {
      advance(entry, ms, record, []);
      entry.open.responded = true;
      entry.open.runResponded = true;
      // turn_duration が書かれないターンもあるので、応答が言い終えていれば終わったとみなす
      if (record.message?.stop_reason === 'end_turn') entry.open.ended = true;
    }
    // スキルを呼んだ応答の分は、呼ぶ前のスキル（あれば）に入れるので、呼び出しを見る前に数える
    countUsage(entry, record, ms, sub);
    for (const block of content) {
      if (block?.type === 'text' && block.text?.trim()) entry.askKind = askKindOf(block.text);
      if (block?.type !== 'tool_use' || !block.id) continue;
      rememberTool(entry, block);
      const run = sub || entry.runAt === null ? null : entry.skillRuns[entry.runAt];
      if (block.name === 'Skill' && block.input?.skill) {
        const name = String(block.input.skill).replace(/^\//, '');
        entry.skills.push([ms, name, 0]);
        if (!sub) openSkillRun(entry, ms, name, 0);
      } else if (run) {
        run.tools += 1;
      }
      if (typeof block.name === 'string' && block.name.startsWith('mcp__')) entry.mcp.push([ms, block.name]);
      if (AGENT_TOOLS.has(block.name)) {
        const traits = traitDayOf(entry, ms);
        traits[4] += 1;
        if (block.input?.run_in_background === true) traits[5] += 1;
      }
      const counts = (entry.toolsByDay[localDateKey(new Date(ms))] ||= TOOL_FAMILIES.map(() => 0));
      counts[toolFamilyOf(block.name)] += 1;
    }
    return;
  }
  if (record.type !== 'user') return;

  // 組み込みコマンド（/model など）の後には SKILL.md が展開されない
  const bodyOf = skillNameOf(record);
  if (entry.command && bodyOf) entry.skills.push([ms, entry.command, 1]);
  if (bodyOf && !sub) addSkillBody(entry, ms, record, entry.command, bodyOf);
  entry.command = null;

  const prompt = sub ? '' : turnPrompt(record);
  if (prompt) {
    const kind = approvalKindOf(prompt, entry.askKind);
    const waitMs = entry.open?.ended ? Math.max(0, ms - entry.open.last) : null;
    entry.askKind = null;
    entry.command = parseSlashCommand(extractTextContent(record.message))?.name.slice(1) || null;
    entry.titles.first ||= titleText(userPrompt(record));
    if (!entry.traits.first) {
      // snippetText は改行を潰すので、手順の判定は潰す前の本文で行う。スラッシュコマンドはコマンド名と引数
      const raw = extractTextContent(record.message, 0).trim();
      const text = raw.startsWith('<') ? prompt : raw;
      entry.traits.first = [text.length, hasChecklist(text)];
    }
    closeSkillRun(entry, ms);
    closeTurn(entry, kind ? RUN_END.approval : RUN_END.done);
    entry.open = {
      start: ms,
      active: 0,
      last: ms,
      ended: false,
      responded: false,
      prompt: prompt.slice(0, PROMPT_MAX),
      approval: kind && [kind, waitMs],
      // 人が最後に触れてからの連続稼働と、その後に Claude が応答したか
      run: 0,
      runResponded: false,
    };
    return;
  }
  const results = [];
  for (const block of content) {
    const tool = block?.type === 'tool_result' ? entry.tools[block.tool_use_id] : null;
    if (!tool) continue;
    results.push(tool);
    if (!block.is_error) for (let i = 0; i < tool.commits; i++) entry.commits.push(ms);
  }
  if (!sub && entry.open) {
    advance(entry, ms, record, results);
    const end = touchOf(record, results);
    if (end !== null) closeRun(entry, ms, end);
  }
  // 待っていたツールを外すのは間隔を数えた後（数える間は「サブエージェント待ち」の判定に要る）
  for (const block of content) if (block?.type === 'tool_result') delete entry.tools[block.tool_use_id];
}

// offset 以降の完全な行だけを読む。戻り値は次回の開始位置
async function scanFrom(path, entry, options) {
  let offset = entry.offset;
  let pending = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { start: offset })) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let start = 0;
    let index;
    while ((index = pending.indexOf(0x0a, start)) !== -1) {
      const line = pending.toString('utf-8', start, index);
      start = index + 1;
      if (!LINE_MARKERS.some((marker) => line.includes(marker))) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // 壊れた行は飛ばす
      }
      accumulateRecord(record, entry, options);
    }
    offset += start;
    pending = pending.subarray(start);
  }
  return offset;
}

function loadCache(cacheFile) {
  try {
    const cache = JSON.parse(readFileSync(cacheFile, 'utf-8'));
    if (cache?.version === CACHE_VERSION && cache.files) return { files: cache.files, listings: cache.listings || {} };
  } catch {
    // 無い・壊れているときは作り直す
  }
  return { files: {}, listings: {} };
}

// どのファイルからも使われなくなった一覧を除く
function usedListings(files, listings) {
  const used = {};
  for (const entry of Object.values(files)) {
    const sigs = [
      entry.skillCtx?.sig,
      ...Object.values(entry.skillCost || {}).flatMap((day) => Object.keys(day.listing)),
    ];
    for (const sig of sigs) if (sig && listings[sig]) used[sig] = listings[sig];
  }
  return used;
}

// 長い指示の冒頭を含むので、本人だけが読めるようにする
function saveCache(cacheFile, files, listings) {
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, files, listings }), { mode: 0o600 });
    renameSync(tmp, cacheFile);
  } catch (err) {
    // キャッシュが無くても次回また走査すれば出せる
    console.error('[analytics] failed to save cache:', err?.message || err);
  }
}

// subagentMs と advisorMs は activeMs の内数（残りがメインセッション）
const emptyDay = () => ({
  stretches: [],
  commits: 0,
  prs: 0,
  activeMs: 0,
  subagentMs: 0,
  advisorMs: 0,
  models: {},
  approvals: [],
  skills: {},
  mcp: {},
  tools: TOOL_FAMILIES.map(() => 0),
  // スキル呼び出し 1 回ごとの標本（呼んだ日に置く。中央値は画面側で出す）:
  // [名前, 人が打ったなら 1, トークン, 出力, 連続稼働 ms, サブエージェント数, ツール呼び出し数, 本文の滞留トークン]
  skillCosts: [],
  // スキルの一覧のキー -> 載せて送ったリクエスト数（一覧の中身は skillListings）
  skillListing: {},
  // スキル名 -> [本文の推定トークン × リクエスト数, リクエスト数]
  skillExec: {},
  // 人が介入するまでの区間: [連続稼働 ms, 終わり方（RUN_ENDS の添字）]
  runs: [],
  // 長く走れたセッションの特徴: メインの入力の合計とリクエスト数（平均コンテキスト用）・圧縮・advisor・サブエージェントの起動数とバックグラウンド
  context: [0, 0],
  compactions: 0,
  advisorCalls: 0,
  agents: [0, 0],
});

// 本体の JSONL のスキル呼び出しを標本にする。サブエージェントの分は後から足す
function skillSamples(entry) {
  return entry.skillRuns.map((run, index) => ({
    run,
    end: run.end,
    agents: 0,
    tokens: run.tokens,
    output: run.output,
    // 数えている途中の分は今の連続稼働までで出す
    activeMs: index === entry.runAt ? runActiveMs(run, entry.open) : run.activeMs,
  }));
}

// サブエージェントは、始まった時刻を含むスキルの呼び出しに丸ごと足す（スキルの後も走り続けた分も含む）
function addSubagentSpend(samples, entry) {
  if (!samples || entry.firstMs === null) return;
  const sample = samples.find(({ run, end }) => run.ms <= entry.firstMs && (end === null || entry.firstMs < end));
  if (!sample) return;
  sample.agents += 1;
  sample.tokens += entry.spend[0];
  sample.output += entry.spend[1];
}

// セッション × 日（ローカル日付）の内訳にする。画面が期間と使い方（対話 / claude -p・プロジェクト）で絞り込んで足すので、
// 足し合わせられない中央値などはここでは出さない
function summarize(dir, files, activeSessions, listings = {}) {
  const sessions = new Map();
  const sessionOf = (sessionId, projectDir) => {
    let session = sessions.get(sessionId);
    if (!session) {
      session = { sessionId, projectDir, cwd: null, headless: false, title: '', firstPrompt: null, days: {} };
      sessions.set(sessionId, session);
    }
    return session;
  };
  const cellOf = (session, date) => (session.days[date] ||= emptyDay());
  const longTurns = { interactive: [], headless: [] };
  const prs = new Map();
  // セッション -> 本体のスキル呼び出しの標本
  const skillSamplesOf = new Map();
  // 画面に送るスキルの一覧（どれかのセッション × 日で使われたものだけ）
  const skillListings = {};

  // 本体を先に見る（cwd と対話 / claude -p の別は本体のものを使う）
  const entries = Object.entries(files)
    .map(([path, entry]) => ({ parts: relative(dir, path).split(sep), entry }))
    .sort((a, b) => a.parts.length - b.parts.length);
  for (const { parts, entry } of entries) {
    const [projectDir] = parts;
    const sessionId = basename(parts[1], '.jsonl');
    const isNew = !sessions.has(sessionId);
    const session = sessionOf(sessionId, projectDir);
    if (isNew) {
      session.cwd = entry.cwd;
      session.headless = entry.headless === true;
    }
    if (parts.length === 2) skillSamplesOf.set(sessionId, skillSamples(entry));
    else addSubagentSpend(skillSamplesOf.get(sessionId), entry);
    const { custom, ai, first } = entry.titles;
    const title = custom || ai || first;
    // タイトルと最初の指示は本体のもの（サブエージェントの JSONL の先頭は親が渡したタスク）
    if (isNew) {
      session.title = title;
      session.firstPrompt = entry.traits.first;
    }
    for (const [date, [contextSum, requests, compactions, advisorCalls, agents, background]] of Object.entries(
      entry.traits.days,
    )) {
      const cell = cellOf(session, date);
      cell.context[0] += contextSum;
      cell.context[1] += requests;
      cell.compactions += compactions;
      cell.advisorCalls += advisorCalls;
      cell.agents[0] += agents;
      cell.agents[1] += background;
    }
    for (const [date, counts] of Object.entries(entry.toolsByDay)) {
      const cell = cellOf(session, date);
      counts.forEach((count, i) => (cell.tools[i] += count));
    }
    const open = toTurn(entry.open);
    for (const [startMs, activeMs, prompt, approval] of open ? [...entry.turns, open] : entry.turns) {
      const cell = cellOf(session, localDateKey(new Date(startMs)));
      cell.stretches.push(activeMs);
      if (approval) cell.approvals.push(approval);
      if (activeMs < LONG_TURN_MS) continue;
      const { cwd, headless } = session;
      longTurns[headless ? 'headless' : 'interactive'].push({
        sessionId,
        projectDir,
        cwd,
        headless,
        title,
        startMs,
        activeMs,
        prompt,
      });
    }
    const running = openRun(entry.open);
    for (const [ms, runMs, end] of running ? [...(entry.runs || []), running] : entry.runs || []) {
      cellOf(session, localDateKey(new Date(ms))).runs.push([runMs, end]);
    }
    for (const [ms, name, byHuman] of entry.skills) {
      // __proto__ や constructor という名前だと、下の ||= が全オブジェクト共通の prototype を書き換える
      if (name in Object.prototype) continue;
      const cell = cellOf(session, localDateKey(new Date(ms)));
      const counts = (cell.skills[name] ||= [0, 0]);
      counts[byHuman ? 0 : 1] += 1;
    }
    for (const [ms, name] of entry.mcp) {
      if (name in Object.prototype) continue;
      const cell = cellOf(session, localDateKey(new Date(ms)));
      cell.mcp[name] = (cell.mcp[name] || 0) + 1;
    }
    for (const ms of entry.commits) {
      const cell = cellOf(session, localDateKey(new Date(ms)));
      cell.commits += 1;
    }
    for (const [url, ms] of Object.entries(entry.prs)) {
      if (!(prs.get(url)?.ms <= ms)) prs.set(url, { ms, session });
    }
    for (const [date, { listing, exec }] of Object.entries(entry.skillCost || {})) {
      const cell = cellOf(session, date);
      for (const [sig, count] of Object.entries(listing)) {
        if (!listings[sig]) continue;
        cell.skillListing[sig] = (cell.skillListing[sig] || 0) + count;
        skillListings[sig] = listings[sig];
      }
      for (const [name, [tokens, count]] of Object.entries(exec)) {
        if (name in Object.prototype) continue;
        const cost = (cell.skillExec[name] ||= [0, 0]);
        cost[0] += tokens;
        cost[1] += count;
      }
    }
    for (const [date, models] of Object.entries(entry.tokens)) {
      const cell = cellOf(session, date);
      for (const [model, tokens] of Object.entries(models)) cell.models[model] = (cell.models[model] || 0) + tokens;
    }
  }
  for (const [sessionId, samples] of skillSamplesOf) {
    const session = sessions.get(sessionId);
    for (const { run, agents, tokens, output, activeMs } of samples) {
      const cell = cellOf(session, localDateKey(new Date(run.ms)));
      cell.skillCosts.push([run.name, run.human, tokens, output, activeMs, agents, run.tools, run.resident]);
    }
  }
  // 同じ PR は複数のセッションに出るので、最初に出たセッション・日で 1 回だけ数える
  for (const { ms, session } of prs.values()) {
    const cell = cellOf(session, localDateKey(new Date(ms)));
    cell.prs += 1;
  }
  for (const { sessionId, projectDir, days, parts } of activeSessions) {
    for (const [date, ms] of Object.entries(days)) {
      const cell = cellOf(sessionOf(sessionId, projectDir), date);
      cell.activeMs += ms;
      cell.subagentMs += parts[date].subagentMs;
      cell.advisorMs += parts[date].advisorMs;
    }
  }
  const shown = [...sessions.values()].filter((session) => Object.keys(session.days).length > 0);
  return {
    // 一番古い記録の日付
    from: shown.flatMap((session) => Object.keys(session.days)).sort()[0] ?? null,
    sessions: shown,
    longTurns: Object.values(longTurns).flatMap((turns) =>
      turns.sort((a, b) => b.startMs - a.startMs).slice(0, LONG_TURNS_MAX),
    ),
    skillListings,
  };
}

async function refresh({ dir, cacheFile }) {
  const { files: cached, listings } = loadCache(cacheFile);
  const files = {};
  for (const file of collectJsonlFiles(dir)) {
    let entry = cached[file.path];
    // 縮んでいたら別物なので先頭から読み直す
    if (!entry || entry.offset > file.size) entry = emptyEntry();
    if (entry.offset < file.size) {
      try {
        entry.offset = await scanFrom(file.path, entry, {
          sub: file.path.includes(`${sep}subagents${sep}`),
          listings,
        });
      } catch {
        // 途中まで足した集計を残すと次回二重に数えるので、捨てて次回先頭から読む
        continue;
      }
    }
    files[file.path] = entry;
  }
  const used = usedListings(files, listings);
  saveCache(cacheFile, files, used);
  return { files, listings: used };
}

let inflight = null;

export async function getAnalytics({
  dir = CLAUDE_PROJECTS_DIR,
  cacheFile = CACHE_FILE,
  activityCacheFile,
  now = Date.now(),
} = {}) {
  // 同時に来た要求は 1 回の走査を共有する
  inflight ||= refresh({ dir, cacheFile }).finally(() => {
    inflight = null;
  });
  const [{ files, listings }, activeSessions] = await Promise.all([
    inflight,
    getSessionActiveMs({ dir, cacheFile: activityCacheFile }),
  ]);
  return { ...summarize(dir, files, activeSessions, listings), generatedAt: new Date(now).toISOString() };
}
