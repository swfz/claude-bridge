import { readFile, stat } from 'fs/promises';
import { join } from 'path';
import {
  CODEX_DIR,
  collectCodexThreads,
  isCodexThreadId,
  readCodexLineChunks,
  readCodexMeta,
  resolveCodexHistory,
  statCodexFile,
} from './codex-files.js';
import { createCodexParser, isCodexMessageLine } from './codex-messages.js';
import { createIncrementalReader } from './jsonl-incremental.js';
import { getScanStore } from './scan-store.js';
import { endsWithQuestion, snippetText } from './session-summary.js';

// Codex の会話をホームの「直近のセッション」に出し、閲覧タブで読むための一覧・履歴・監視。
// Claude Code の JSONL とは置き場も形式も別なので、claude-sessions.js / jsonl-watcher.js とは分けてある。

const TITLE_MAX = 100;
const TEXT_MAX = 180;
const DAY_MS = 24 * 60 * 60 * 1000;
// 起動中かどうかを知る手段が無いので、これだけ書き込みが無ければターンの途中で止まったとみなす
const STALLED_MS = 10 * 60 * 1000;

const SCAN_KIND = 'codex';
// 集める条件や値の形を変えたら上げる（保存済みの結果を作り直させる）
const SCAN_VERSION = 1;

const createScan = () => ({
  model: '',
  firstUserMessage: '',
  lastUserMessage: '',
  lastAssistantMessage: '',
  lastAssistantQuestion: false,
  turnState: null,
  contextUsage: null,
});

const TURN_STATES = { task_started: 'midway', task_complete: 'ended', turn_aborted: 'interrupted' };

// 一覧の行に要るものだけを集める。値は保存されるので JSON にできるものだけにする
export function collectCodexScan(record, value) {
  if (record?.type === 'turn_context') {
    if (typeof record.payload?.model === 'string') value.model = record.payload.model;
    return;
  }
  const type = record?.type === 'event_msg' ? record.payload?.type : null;
  if (TURN_STATES[type]) {
    value.turnState = TURN_STATES[type];
    return;
  }
  const parser = createCodexParser();
  parser.push({ type: 'turn_context', payload: { model: value.model } });
  const messages = parser.push(record);
  value.contextUsage = parser.contextUsage() || value.contextUsage;
  for (const m of messages) {
    if (!m.content) continue;
    if (m.role === 'human' && !m.sender) {
      const text = snippetText(m.content).slice(0, TEXT_MAX);
      if (!value.firstUserMessage) value.firstUserMessage = text;
      value.lastUserMessage = text;
    } else if (m.role === 'assistant') {
      value.lastAssistantMessage = snippetText(m.content).slice(0, TEXT_MAX);
      value.lastAssistantQuestion = endsWithQuestion(m.content);
    }
  }
}

const reader = createIncrementalReader({
  prefilter: isCodexMessageLine,
  createValue: createScan,
  collect: collectCodexScan,
  persist: { kind: SCAN_KIND, version: SCAN_VERSION, serialize: (v) => v, deserialize: (v) => v },
});

async function eachMessageRecord(file, start, onRecord) {
  let end = start;
  for await (const chunk of readCodexLineChunks(file, start)) {
    for (const line of chunk.lines) {
      if (!isCodexMessageLine(line)) continue;
      try {
        onRecord(JSON.parse(line));
      } catch {
        // 壊れた行は飛ばす
      }
    }
    end = chunk.end;
  }
  return end;
}

// 圧縮したファイルは追記されないので、差分走査ではなく 1 回読んだ結果を覚えておく
const compressedScans = new Map();

async function scanCompressed(file, info) {
  const same = (hit) => hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size;
  const cached = compressedScans.get(file.path);
  if (same(cached)) return cached.value;
  const saved = getScanStore()?.getScan(SCAN_KIND, SCAN_VERSION, file.path);
  if (same(saved)) {
    compressedScans.set(file.path, saved);
    return saved.value;
  }
  const value = createScan();
  try {
    await eachMessageRecord(file, 0, (record) => collectCodexScan(record, value));
  } catch {
    return value; // 途中で読めなくなった結果は覚えない
  }
  const entry = { ...info, offset: info.size, value };
  compressedScans.set(file.path, entry);
  getScanStore()?.putScan(SCAN_KIND, SCAN_VERSION, file.path, entry);
  return value;
}

const scanFile = async (file, info) =>
  (file.compressed ? await scanCompressed(file, info) : await reader.read(file.path, info)) || createScan();

export function clearCodexScanCache() {
  compressedScans.clear();
  reader.clear();
}

// 会話の名前（session_index.jsonl。追記式なので同じ ID は後の行が新しい）→ Map<会話 ID, 名前>
let titleCache = { key: '', titles: new Map() };

export async function readCodexTitles(codexDir = CODEX_DIR) {
  const path = join(codexDir, 'session_index.jsonl');
  try {
    const info = await stat(path);
    const key = `${path}:${info.mtimeMs}:${info.size}`;
    if (titleCache.key === key) return titleCache.titles;
    const titles = new Map();
    for (const line of (await readFile(path, 'utf-8')).split('\n')) {
      try {
        const { id, thread_name: name } = JSON.parse(line);
        if (id && typeof name === 'string') titles.set(id, name);
      } catch {
        // 空行・書きかけ
      }
    }
    titleCache = { key, titles };
    return titles;
  } catch {
    return new Map();
  }
}

// 複数ファイルに分かれた会話のまとめ。冒頭の依頼は最初のもの、それ以外は最後に値があったもの
function mergeScans(scans) {
  const last = (key) => scans.findLast((s) => s[key])?.[key];
  const replied = scans.findLast((s) => s.lastAssistantMessage);
  return {
    firstUserMessage: scans.find((s) => s.firstUserMessage)?.firstUserMessage || '',
    lastUserMessage: last('lastUserMessage') || '',
    lastAssistantMessage: replied?.lastAssistantMessage || '',
    lastAssistantQuestion: !!replied?.lastAssistantQuestion,
    turnState: last('turnState') || null,
    contextUsage: last('contextUsage') || null,
  };
}

// ホームの「直近のセッション」に混ぜる Codex の会話。形は listRecentSessions() の行に合わせ、agent: 'codex' を付ける。
// period（{from, to}。ローカル日付）は最終更新日で見る（Claude 側のような日別の活動集計は無い）
export async function listRecentCodexSessions({
  days = 7,
  limit = 50,
  codexDir = CODEX_DIR,
  now = Date.now(),
  includeSessionIds = [],
  period = null,
  includeHeadless = false,
} = {}) {
  const pinned = new Set(includeSessionIds);
  const inRange = period
    ? (mtimeMs) => {
        const day = localDate(mtimeMs);
        return day >= period.from && day <= period.to;
      }
    : (mtimeMs) => mtimeMs >= now - days * DAY_MS;

  const candidates = [];
  await Promise.all(
    [...(await collectCodexThreads(codexDir))].map(async ([id, files]) => {
      const infos = await Promise.all(files.map(statCodexFile));
      const mtimeMs = Math.max(0, ...infos.map((i) => i?.mtimeMs || 0));
      if (pinned.has(id) || inRange(mtimeMs)) candidates.push({ id, files, infos, mtimeMs });
    }),
  );
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const titles = await readCodexTitles(codexDir);
  const sessions = [];
  // 圧縮ファイルの展開が重なるとメモリを食うので 1 件ずつ読む（2 回目からはキャッシュ）
  for (const { id, files, infos, mtimeMs } of candidates) {
    if (sessions.length >= limit && !pinned.has(id)) continue;
    const meta = await readCodexMeta(files.at(-1));
    if (!meta || meta.subagent || (meta.headless && !includeHeadless && !pinned.has(id))) continue;
    const scans = [];
    for (const [i, file] of files.entries()) if (infos[i]) scans.push(await scanFile(file, infos[i]));
    const summary = mergeScans(scans);
    // 開いただけで何もやり取りしていないもの
    if (!summary.firstUserMessage && !summary.lastAssistantMessage) continue;
    const running = summary.turnState === 'midway' && now - mtimeMs < STALLED_MS;
    sessions.push({
      agent: 'codex',
      sessionId: id,
      projectDir: null,
      cwd: meta.cwd,
      gitBranch: meta.gitBranch,
      updatedAt: new Date(mtimeMs).toISOString(),
      size: infos.reduce((sum, i) => sum + (i?.size || 0), 0),
      title: snippetText(titles.get(id) || summary.firstUserMessage).slice(0, TITLE_MAX),
      ...summary,
      lastUserMessage: summary.lastUserMessage === summary.firstUserMessage ? '' : summary.lastUserMessage,
      turnState: running ? null : summary.turnState,
      artifacts: [],
    });
  }
  return sessions;
}

function localDate(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 閲覧タブを開くときの情報。クライアントの値は使わず、会話 ID だけから引く。無ければ null
export async function findCodexSession(threadId, { codexDir = CODEX_DIR } = {}) {
  if (!isCodexThreadId(threadId)) return null;
  const files = (await collectCodexThreads(codexDir)).get(threadId);
  const meta = files && (await readCodexMeta(files.at(-1)));
  if (!meta) return null;
  return { cwd: meta.cwd, title: snippetText((await readCodexTitles(codexDir)).get(threadId) || '') };
}

// 会話の全文（フォーク元・前のファイルの分も含む）
export async function loadCodexHistory(threadId, { codexDir = CODEX_DIR } = {}) {
  const chain = await resolveCodexHistory(threadId, await collectCodexThreads(codexDir));
  const parser = createCodexParser();
  const messages = [];
  for (const { file, end } of chain) {
    try {
      await eachMessageRecord(file, 0, (record) => {
        if (!(record.ordinal >= end)) messages.push(...parser.push(record));
      });
    } catch (err) {
      console.error(`[codex] ${file.name} を読めませんでした:`, err.message);
    }
  }
  return messages;
}

// 閲覧タブで開いている Codex の会話の新着を配る。
// Codex は続きを別ファイルに書いたり、古いファイルを圧縮・展開したりするので、1 ファイルを fs.watch せず、
// 定期的に見に行って「配り終えた番号（ordinal）より後ろ」だけを配る
export class CodexWatcher {
  constructor({ codexDir = CODEX_DIR, pollMs = 1000, rescanEvery = 5 } = {}) {
    this.codexDir = codexDir;
    this.pollMs = pollMs;
    this.rescanEvery = rescanEvery;
    this.watches = new Map();
  }

  // 返す Promise は既存の分を読み飛ばし終えたら解決する（以後に書かれたものだけを配る）
  start({ bridgeSessionId, threadId, onMessage }) {
    this.stop(bridgeSessionId);
    const watch = {
      threadId,
      file: null,
      offset: 0,
      size: -1,
      lastOrdinal: -1,
      ticks: 0,
      stopped: false,
      timer: null,
      parser: createCodexParser(),
      emit: (m) => onMessage({ type: 'chat_message', bridgeSessionId, ...m }),
    };
    this.watches.set(bridgeSessionId, watch);
    const loop = async (first) => {
      try {
        await this._poll(watch, first);
      } catch (err) {
        console.error('[codex] 新着を読めませんでした:', err.message);
      }
      if (watch.stopped) return;
      watch.timer = setTimeout(loop, this.pollMs, false);
      watch.timer.unref?.();
    };
    return loop(true);
  }

  async _poll(watch, first) {
    if (first || watch.ticks % this.rescanEvery === 0) await this._followLatestFile(watch, first);
    watch.ticks += 1;
    if (!watch.file) return;
    const info = await statCodexFile(watch.file);
    if (!info || info.size === watch.size) return;
    // 圧縮したファイルは途中から読めないので毎回先頭から（番号で読み飛ばす）
    const start = watch.file.compressed || info.size < watch.offset ? 0 : watch.offset;
    watch.offset = await eachMessageRecord(watch.file, start, (record) => {
      const isNew = !(record.ordinal <= watch.lastOrdinal);
      if (isNew && Number.isInteger(record.ordinal)) watch.lastOrdinal = record.ordinal;
      const messages = watch.parser.push(record);
      if (first || !isNew || watch.stopped) return;
      for (const m of messages) watch.emit(m);
    });
    watch.size = info.size;
  }

  async _followLatestFile(watch, first) {
    const latest = (await collectCodexThreads(this.codexDir)).get(watch.threadId)?.at(-1);
    if (!latest || latest.path === watch.file?.path) return;
    const isContinuation = watch.file && latest.name !== watch.file.name;
    watch.file = latest;
    watch.offset = 0;
    watch.size = -1;
    if (first || !isContinuation) return;
    // 続きのファイルは途中まで巻き戻して始まることがあり、番号も巻き戻る
    const base = (await readCodexMeta(latest))?.base;
    if (base) watch.lastOrdinal = Math.min(watch.lastOrdinal, base.end - 1);
  }

  stop(bridgeSessionId) {
    const watch = this.watches.get(bridgeSessionId);
    if (!watch) return;
    watch.stopped = true;
    clearTimeout(watch.timer);
    this.watches.delete(bridgeSessionId);
  }
}
