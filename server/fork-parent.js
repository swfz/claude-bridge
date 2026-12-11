// `/branch` で分岐したセッションの親（分岐元）の会話 ID を JSONL の先頭から引く。
// 分岐先の JSONL は session-owner・api-request-route の後に元の会話を同じ uuid のまま複製し、
// 複製行に `forkedFrom: {sessionId, messageUuid}` を付ける（v2.1.345 の実測）ので、
// 最初の forkedFrom を持つレコードまで（先頭の数十行）を読めば足りる。親子関係は別ファイルに保存しない。
//
// allSessions() は同期なので、ここは「キャッシュを同期で引く（peek）」と「非同期で埋める（refresh）」に分ける。
// 一度見つかった親は不変なので永続に覚える。見つからなかったものは、最初の会話レコードが forkedFrom を
// 持たなかった（分岐ではない）か、上限の行数を読み切ったら確定し、それ以外（まだ書きかけ）は
// mtime と大きさが変わったときだけ読み直す。
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { createInterface } from 'readline';

const SESSION_ID_RE = /^[\w-]+$/;
const DEFAULT_MAX_LINES = 50;
// 会話のレコード（ここに forkedFrom が無ければ分岐ではない）
const CONVERSATION_TYPES = new Set(['user', 'assistant']);

// JSONL の先頭を読み、{parent, settled} を返す。parent は分岐元の ID（無ければ null）、
// settled は「この先を読んでも変わらない」か
export async function readForkParent(filePath, { maxLines = DEFAULT_MAX_LINES } = {}) {
  const stream = createReadStream(filePath, { encoding: 'utf-8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lines = 0;
  let result = null;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines++;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        // 書きかけの行
        if (lines >= maxLines) break;
        continue;
      }
      const forkedFrom = record?.forkedFrom?.sessionId;
      if (typeof forkedFrom === 'string' && SESSION_ID_RE.test(forkedFrom)) {
        result = { parent: forkedFrom, settled: true };
        break;
      }
      if (CONVERSATION_TYPES.has(record?.type)) {
        result = { parent: null, settled: true };
        break;
      }
      if (lines >= maxLines) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return result || { parent: null, settled: lines >= maxLines };
}

// ファイル単位のキャッシュ。peek(filePath) は覚えている親（無ければ null）、
// refresh(filePath) は必要なら読み直して、親が変わったら true を返す（同じファイルの並行呼び出しは共有）
export function createForkParentCache({ read = readForkParent, statFile = stat } = {}) {
  // filePath -> {parent, settled, mtimeMs, size}
  const entries = new Map();
  const inFlight = new Map();

  function peek(filePath) {
    return (filePath && entries.get(filePath)?.parent) || null;
  }

  // 分岐を検知した経路（watcher の onForked）から親を先に入れておく（読み直しを待たずに入れ子にするため）
  function set(filePath, parent) {
    if (!filePath || typeof parent !== 'string' || !SESSION_ID_RE.test(parent)) return;
    entries.set(filePath, { parent, settled: true, mtimeMs: null, size: null });
  }

  async function doRefresh(filePath) {
    const before = entries.get(filePath);
    if (before?.settled) return false;
    let st;
    try {
      st = await statFile(filePath);
    } catch {
      // まだ無い（付け替え直後）・消えた。次の呼び出しで見直す
      return false;
    }
    if (before && before.mtimeMs === st.mtimeMs && before.size === st.size) return false;
    let found;
    try {
      found = await read(filePath);
    } catch {
      return false;
    }
    // 読んでいる間に set() で埋まっていたらそちらを使う
    const current = entries.get(filePath);
    if (current?.settled) return false;
    entries.set(filePath, { parent: found.parent, settled: found.settled, mtimeMs: st.mtimeMs, size: st.size });
    return (current?.parent || null) !== found.parent;
  }

  function refresh(filePath) {
    if (!filePath) return Promise.resolve(false);
    if (entries.get(filePath)?.settled) return Promise.resolve(false);
    let p = inFlight.get(filePath);
    if (!p) {
      p = doRefresh(filePath).finally(() => inFlight.delete(filePath));
      inFlight.set(filePath, p);
    }
    return p;
  }

  return { peek, set, refresh, clear: () => entries.clear() };
}

// 付け替え（`/branch`・`/clear`）で、分岐元を閲覧タブとして開き直すか。
// 分岐（複製行の forkedFrom.sessionId が付け替え前の ID と同じ）のときだけ開く。`/clear` の新しい会話には
// 複製行が無いので onForked 自体が呼ばれないが、呼ばれても元の ID と食い違えば開かない。
// 同じ claudeSessionId のタブ（種類を問わない）が既にあれば開かない
export function shouldOpenForkParent({ forkedFromId, previousId, sessions }) {
  if (!forkedFromId || !previousId || forkedFromId !== previousId) return false;
  return !(sessions || []).some((s) => s?.claudeSessionId === forkedFromId);
}
