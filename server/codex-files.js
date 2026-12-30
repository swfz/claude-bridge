import { createReadStream } from 'fs';
import { readdir, stat } from 'fs/promises';
import { homedir } from 'os';
import { basename, join } from 'path';
import { createZstdDecompress } from 'zlib';
import { readLineChunks, splitLineChunks } from './jsonl-incremental.js';

// Codex（CLI / Desktop）の会話ログ（rollout）の置き場と、会話 1 本分のファイルの辿り方。
// 形式の実測は docs/codex.md。

export const CODEX_DIR = process.env.CLAUDE_BRIDGE_CODEX_DIR || process.env.CODEX_HOME || join(homedir(), '.codex');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const THREAD_ID_RE = new RegExp(`^${UUID}$`);
// 会話の続きを別ファイルに書いたものは `<会話 ID>_<別の ID>` になる
const ROLLOUT_RE = new RegExp(`^(rollout-[\\dT-]+-(${UUID})(?:_${UUID})?)\\.jsonl(\\.zst)?$`);

export const isCodexThreadId = (id) => typeof id === 'string' && THREAD_ID_RE.test(id);

// → Map<会話 ID, [{path, name, threadId, compressed}]>（各配列は古い順）。中身も stat も読まない。
// ファイル名の先頭が作成日時なので、名前順がそのまま書かれた順になる
export async function collectCodexThreads(codexDir = CODEX_DIR) {
  let entries;
  try {
    entries = await readdir(join(codexDir, 'sessions'), { recursive: true });
  } catch {
    return new Map(); // Codex を使っていない
  }
  const byName = new Map();
  for (const entry of entries) {
    const m = ROLLOUT_RE.exec(basename(entry));
    if (!m) continue;
    const [, name, threadId, zst] = m;
    // 圧縮・展開の途中で両方あるときは、追記される側（圧縮していないほう）を使う
    if (zst && byName.has(name)) continue;
    byName.set(name, { path: join(codexDir, 'sessions', entry), name, threadId, compressed: !!zst });
  }
  const threads = new Map();
  for (const file of [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!threads.has(file.threadId)) threads.set(file.threadId, []);
    threads.get(file.threadId).push(file);
  }
  return threads;
}

// start は圧縮していないファイルでだけ使える（圧縮したものは追記されないので、いつも先頭から読む）
export function readCodexLineChunks(file, start = 0) {
  if (!file.compressed) return readLineChunks(file.path, start);
  const source = createReadStream(file.path);
  const unzip = createZstdDecompress();
  source.on('error', (err) => unzip.destroy(err));
  unzip.on('close', () => source.destroy());
  return splitLineChunks(source.pipe(unzip));
}

// 1 行目（session_meta）は書き換わらないので、読めたものはファイル名で覚え続ける
const metaCache = new Map();

export function normalizeCodexMeta(record) {
  const p = record?.type === 'session_meta' ? record.payload : null;
  if (!p || !isCodexThreadId(p.id)) return null;
  const base = p.history_base;
  return {
    id: p.id,
    cwd: typeof p.cwd === 'string' ? p.cwd : '',
    gitBranch: typeof p.git?.branch === 'string' ? p.git.branch : '',
    // 承認の自動レビュー（guardian）や spawn されたエージェントは source がオブジェクトになる
    subagent: p.source !== null && typeof p.source === 'object',
    // `codex exec`（非対話）。claude -p と同じ扱いにする
    headless: p.source === 'exec',
    startOrdinal: Number.isInteger(record.ordinal) ? record.ordinal : 0,
    base:
      isCodexThreadId(base?.thread_id) && Number.isInteger(base.end_ordinal_exclusive)
        ? { threadId: base.thread_id, end: base.end_ordinal_exclusive }
        : null,
  };
}

// 読めない・旧形式（session_meta を持たない 2025 年のもの）は null
export async function readCodexMeta(file) {
  if (metaCache.has(file.path)) return metaCache.get(file.path);
  let first = null;
  try {
    for await (const { lines } of readCodexLineChunks(file)) {
      first = lines[0];
      break;
    }
    if (first === null) return null; // まだ 1 行も書かれていない
    const meta = normalizeCodexMeta(JSON.parse(first));
    metaCache.set(file.path, meta);
    return meta;
  } catch {
    return null;
  }
}

export async function statCodexFile(file) {
  try {
    const { mtimeMs, size } = await stat(file.path);
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

// 会話 1 本を読むのに要るファイルを古い順に返す: [{file, end}]。end は「この番号（ordinal）の手前まで」。
// 続きのファイル・フォークは history_base に「どの会話の・どこまで」を持つので、葉から根へ辿る
export async function resolveCodexHistory(threadId, threads) {
  const own = threads.get(threadId);
  if (!own) return [];
  const chain = [];
  const visited = new Set();
  let file = own.at(-1);
  let end = Infinity;
  while (file && !visited.has(file.path)) {
    visited.add(file.path);
    chain.unshift({ file, end });
    const base = (await readCodexMeta(file))?.base;
    if (!base) break;
    end = Math.min(end, base.end);
    file = await findBaseFile(threads.get(base.threadId) || [], file, base.end);
  }
  return chain;
}

// 分岐点を含むファイル: 分岐点より前から始まっている、いちばん新しいもの
async function findBaseFile(candidates, current, end) {
  for (const file of [...candidates].reverse()) {
    if (file.name >= current.name) continue;
    const meta = await readCodexMeta(file);
    if (meta && meta.startOrdinal < end) return file;
  }
  return null;
}
