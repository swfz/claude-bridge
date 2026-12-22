import { basename, dirname } from 'path';
import { collectSessionFiles, isHeadlessEntrypoint } from './claude-sessions.js';
import { readLineChunks } from './jsonl-incremental.js';
import { CLAUDE_PROJECTS_DIR, extractTextContent, humanMessageFields, isInjectedUserRecord } from './jsonl-utils.js';
import { openDatabase } from './scan-store.js';
import { readSessionSummary } from './session-summary.js';

// 会話の本文の全文検索（SQLite FTS5）。人の発言・Claude の応答・タイトルを入れ、ツールの入出力は入れない。
// 索引は JSONL から作り直せるので、消えても困らない。
//
// トークナイザは trigram。既定の unicode61 は空白で区切るので、日本語の文が丸ごと 1 語になって引けない。
// trigram は 3 文字未満の語を引けないので、短い語だけ LIKE で全件を見る（「予算」「検索」のような 2 文字の語は多い）。

// テーブルの形・索引に入れる条件を変えたら上げる（中身を捨てて作り直す）
const SCHEMA_VERSION = 1;

const SCHEMA = `
  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    headless INTEGER NOT NULL DEFAULT 0,
    mtime_ms REAL NOT NULL DEFAULT -1,
    size INTEGER NOT NULL DEFAULT -1,
    offset INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    ts TEXT NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX messages_file ON messages(file_id);
  CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='id', tokenize='trigram');
  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
`;

// 貼り付けたログなどで索引が膨らまないよう、1 件の本文はここで切る
const TEXT_MAX = 20000;
// 1 回の書き込みに入れる文字数。書き込みは同期なので、大きくすると他の応答を待たせる
const BATCH_CHARS = 100000;
const MAX_TERMS = 8;
const SNIPPETS_PER_SESSION = 3;
const SNIPPET_BEFORE = 30;
const SNIPPET_LENGTH = 160;
// 前後のやり取り: 当たった発言の前後に何件ずつ出すか・当たった発言とそれ以外の文字数
const CONTEXT_MESSAGES = 3;
const CONTEXT_HIT = { before: 200, length: 1000 };
const CONTEXT_OTHER = { before: 0, length: 300 };
const QUERY_MAX = 200;
const TRIGRAM_MIN = 3;
// セッション ID とみなす最短の長さ（画面に出している先頭 8 文字で引けるように）
const SESSION_ID_MIN = 8;

// JSON.parse の前の安価なふるい。ツールの結果だけの user レコードは大きいのに本文が無いので読まない
function mayHaveText(line) {
  if (line.includes('"type":"user"')) return !line.includes('"tool_result"') || line.includes('"type":"text"');
  return line.includes('"type":"assistant"') || line.includes('-title"') || line.includes('"queue-operation"');
}

// JSONL の 1 レコード → {role: 'human' | 'assistant' | 'title', text}。検索の対象にしないものは null
export function searchableText(record) {
  const of = (role, text) => {
    const trimmed = typeof text === 'string' ? text.replaceAll('\0', '').trim().slice(0, TEXT_MAX) : '';
    return trimmed ? { role, text: trimmed } : null;
  };
  switch (record?.type) {
    case 'custom-title':
      return of('title', record.customTitle);
    case 'ai-title':
      return of('title', record.aiTitle);
    case 'assistant':
      return of('assistant', extractTextContent(record.message));
    case 'user': {
      // スキルの展開・タスク通知・自動コンパクトの要約など、人が打っていないもの
      if (isInjectedUserRecord(record)) return null;
      const text = extractTextContent(record.message);
      return text ? of('human', humanMessageFields(record, text).content) : null;
    }
    case 'queue-operation':
      // 作業中に送った指示。user レコードとしても残るものと、ここにしか残らないものがある（重複は search で除く）
      if (record.operation !== 'enqueue' || typeof record.content !== 'string') return null;
      return searchableText({ type: 'user', message: { content: record.content } });
    default:
      return null;
  }
}

// 空白区切りの語。大文字小文字は区別しない
export function parseTerms(query) {
  if (typeof query !== 'string') return [];
  const terms = query.slice(0, QUERY_MAX).replaceAll('\0', '').toLowerCase().split(/\s+/).filter(Boolean);
  return [...new Set(terms)].slice(0, MAX_TERMS);
}

// 最初に語が出てくるあたりを length 文字で切り出す
export function excerptAround(text, terms, { before, length }) {
  const lower = text.toLowerCase();
  const hits = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0);
  const first = hits.length > 0 ? Math.min(...hits) : 0;
  // 全体が入る長さなら前を削らない
  const start = text.length <= length ? 0 : Math.max(0, first - before);
  const end = start + length;
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export const snippetAround = (text, terms) =>
  excerptAround(text.replace(/\s+/g, ' '), terms, { before: SNIPPET_BEFORE, length: SNIPPET_LENGTH });

export function createSearchIndex(file, { dir = CLAUDE_PROJECTS_DIR } = {}) {
  const db = openDatabase(file, {
    version: SCHEMA_VERSION,
    schema: SCHEMA,
    tables: ['messages_fts', 'messages', 'files'],
  });
  const sql = {
    files: db.prepare('SELECT id, path, mtime_ms, size, offset FROM files'),
    addFile: db.prepare('INSERT OR IGNORE INTO files (path) VALUES (?)'),
    file: db.prepare('SELECT id, path, mtime_ms, size, offset FROM files WHERE path = ?'),
    deleteFile: db.prepare('DELETE FROM files WHERE id = ?'),
    deleteMessages: db.prepare('DELETE FROM messages WHERE file_id = ?'),
    advance: db.prepare('UPDATE files SET offset = ?, headless = max(headless, ?) WHERE id = ? AND offset = ?'),
    finish: db.prepare('UPDATE files SET mtime_ms = ?, size = ? WHERE id = ?'),
    addMessage: db.prepare('INSERT INTO messages (file_id, role, ts, text) VALUES (?, ?, ?, ?)'),
    matchFts: db.prepare(
      'SELECT DISTINCT file_id FROM messages WHERE id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)',
    ),
    matchLike: db.prepare("SELECT DISTINCT file_id FROM messages WHERE text LIKE ? ESCAPE '\\'"),
    candidates: db.prepare('SELECT id, path, mtime_ms, headless FROM files ORDER BY mtime_ms DESC'),
    messages: db.prepare('SELECT id, role, ts, text FROM messages WHERE file_id = ? ORDER BY id DESC'),
    message: db.prepare("SELECT id, file_id, role, ts, text FROM messages WHERE id = ? AND role <> 'title'"),
    before: db.prepare(
      "SELECT id, role, ts, text FROM messages WHERE file_id = ? AND id < ? AND role <> 'title' ORDER BY id DESC LIMIT ?",
    ),
    after: db.prepare(
      "SELECT id, role, ts, text FROM messages WHERE file_id = ? AND id > ? AND role <> 'title' ORDER BY id LIMIT ?",
    ),
  };

  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const removeFile = (id) =>
    transaction(() => {
      sql.deleteMessages.run(id);
      sql.deleteFile.run(id);
    });

  const indexFile = async ({ filePath, mtimeMs, size }, known) => {
    let row = known;
    if (row && row.mtime_ms === mtimeMs && row.size === size) return;
    // 縮んでいたら別物なので先頭から入れ直す
    if (row && size < row.offset) {
      removeFile(row.id);
      row = null;
    }
    if (!row) {
      sql.addFile.run(filePath);
      row = sql.file.get(filePath);
    }

    let { offset } = row;
    let batch = [];
    let chars = 0;
    let headless = 0;
    // 同じタイトルが会話中に何度も書かれる
    const titles = new Set();
    // 本文と読み終えた位置を同時に書く。別のサーバーが先に進めていたら（offset が合わない）二重に入れずにやめる
    const flush = (end) => {
      const advanced = transaction(() => {
        if (sql.advance.run(end, headless, row.id, offset).changes === 0) return false;
        for (const m of batch) sql.addMessage.run(row.id, m.role, m.ts, m.text);
        return true;
      });
      offset = end;
      batch = [];
      chars = 0;
      return advanced;
    };

    let end = offset;
    if (size > offset) {
      for await (const chunk of readLineChunks(filePath, offset)) {
        for (const line of chunk.lines) {
          if (!mayHaveText(line)) continue;
          let record;
          let found;
          try {
            record = JSON.parse(line);
            found = searchableText(record);
          } catch {
            continue; // 壊れた行
          }
          if (isHeadlessEntrypoint(record.entrypoint)) headless = 1;
          if (!found || (found.role === 'title' && titles.has(found.text))) continue;
          if (found.role === 'title') titles.add(found.text);
          batch.push({ ...found, ts: typeof record.timestamp === 'string' ? record.timestamp : '' });
          chars += found.text.length;
        }
        end = chunk.end;
        if (chars >= BATCH_CHARS && !flush(end)) return;
      }
    }
    if (end > offset && !flush(end)) return;
    sql.finish.run(mtimeMs, size, row.id);
  };

  // {done, total}。索引を更新していないときは null
  let progress = null;
  let inflight = null;
  let closed = false;

  const runRefresh = async () => {
    const files = collectSessionFiles(dir); // 新しい順。初回の途中でも最近のものから引けるようになる
    const known = new Map(sql.files.all().map((row) => [row.path, row]));
    const changed = files.filter(({ filePath, mtimeMs, size }) => {
      const row = known.get(filePath);
      return !row || row.mtime_ms !== mtimeMs || row.size !== size;
    });
    progress = { done: 0, total: changed.length };
    for (const target of changed) {
      if (closed) return;
      try {
        await indexFile(target, known.get(target.filePath));
      } catch (err) {
        // 読めない・ロック中のファイルは次回に回す
        console.error('[search-index] 索引に入れられませんでした:', target.filePath, err?.message || err);
      }
      progress.done++;
    }
    // 消えた JSONL は再開できないので外す。一覧ごと読めなかったとき（0 件）は消さない
    if (files.length === 0) return;
    const existing = new Set(files.map((f) => f.filePath));
    for (const [path, row] of known) if (!closed && !existing.has(path)) removeFile(row.id);
  };

  // 増えた分だけ索引に足す。同時に来た要求は 1 回の更新を共有する
  const refresh = () => {
    inflight ||= runRefresh().finally(() => {
      inflight = null;
      progress = null;
    });
    return inflight;
  };

  const matchingFileIds = (term) => {
    const rows =
      [...term].length >= TRIGRAM_MIN
        ? sql.matchFts.all(`"${term.replaceAll('"', '""')}"`)
        : sql.matchLike.all(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
    return new Set(rows.map((r) => r.file_id));
  };

  // 全部の語が会話のどこかに出てくるセッション（同じ発言の中でなくてよい）を、最後に動いた順で返す。
  // 語がセッション ID の先頭と一致するときは、そのセッションを一番上に出す（ID に触れているだけの会話より先に）
  const search = async (query, { limit = 50, includeHeadless = false } = {}) => {
    const terms = parseTerms(query);
    if (terms.length === 0) return { sessions: [], total: 0 };
    const sets = terms.map(matchingFileIds);
    const idTerms = terms.filter((t) => t.length >= SESSION_ID_MIN);
    const hits = sql.candidates
      .all()
      .map((row) => {
        const sessionId = basename(row.path, '.jsonl');
        return { ...row, sessionId, idTerm: idTerms.find((t) => sessionId.toLowerCase().startsWith(t)) };
      })
      // ID で名指ししたものは claude -p のセッションでも出す
      .filter((row) => includeHeadless || !row.headless || row.idTerm)
      .filter((row) => terms.every((t, i) => t === row.idTerm || sets[i].has(row.id)))
      .sort((a, b) => Boolean(b.idTerm) - Boolean(a.idTerm));
    const sessions = await Promise.all(
      hits.slice(0, limit).map(async ({ id, path, mtime_ms: mtimeMs, sessionId, idTerm }) => {
        const seen = new Set();
        const messages = sql.messages.all(id);
        const matched = messages
          .map((m) => ({ ...m, hits: terms.filter((t) => m.text.toLowerCase().includes(t)).length }))
          .filter((m) => {
            const key = `${m.role}:${m.text}`;
            if (m.hits === 0 || seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        // 多くの語を含む発言から。同じなら新しいもの（sort は安定）。タイトルは見出しに出るので抜粋には使わない
        const spoken = matched.filter((m) => m.role !== 'title');
        // ID だけで当たったときは、何の会話か分かるように最後の発言を出す
        const latest = idTerm ? messages.filter((m) => m.role !== 'title').slice(0, 1) : [];
        const matches = (spoken.length > 0 ? spoken : latest)
          .sort((a, b) => b.hits - a.hits)
          .slice(0, SNIPPETS_PER_SESSION)
          .map(({ id: messageId, role, ts, text }) => ({ id: messageId, role, ts, text: snippetAround(text, terms) }));
        const summary = await readSessionSummary(path);
        return {
          sessionId,
          idMatch: Boolean(idTerm),
          projectDir: basename(dirname(path)),
          updatedAt: new Date(mtimeMs).toISOString(),
          title: summary.title || '',
          cwd: summary.cwd || '',
          gitBranch: summary.gitBranch || '',
          matches,
          matchCount: spoken.length,
        };
      }),
    );
    return { sessions, total: hits.length };
  };

  // 当たった発言（search が返した matches の id）の前後のやり取り。近いもの同士は 1 つにまとめ、
  // 離れた箇所ごとに分けて会話の順で返す → [[{id, role, ts, text, hit}]]
  const context = (query, messageIds) => {
    const terms = parseTerms(query);
    const ids = (Array.isArray(messageIds) ? messageIds : [])
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .slice(0, SNIPPETS_PER_SESSION)
      .sort((a, b) => a - b);
    const groups = [];
    for (const id of ids) {
      const center = sql.message.get(id);
      if (!center) continue;
      const window = [
        ...sql.before.all(center.file_id, id, CONTEXT_MESSAGES).reverse(),
        center,
        ...sql.after.all(center.file_id, id, CONTEXT_MESSAGES),
      ];
      const last = groups.at(-1);
      const overlaps = last?.some((m) => m.id === window[0].id);
      if (overlaps) last.push(...window.filter((m) => m.id > last.at(-1).id));
      else groups.push(window);
    }
    return groups.map((messages) => {
      // 作業中に送った指示は、同じ本文が続けて 2 回入ることがある。1 つにするときは、
      // 検索が返した id の方を残す（画面はその id の位置までスクロールする）
      const unique = [];
      for (const m of messages) {
        const prev = unique.at(-1);
        if (prev?.role !== m.role || prev.text !== m.text) unique.push(m);
        else if (ids.includes(m.id)) unique[unique.length - 1] = m;
      }
      return unique.map(({ id, role, ts, text }) => {
        const hit = terms.some((t) => text.toLowerCase().includes(t));
        return { id, role, ts, hit, text: excerptAround(text, terms, hit ? CONTEXT_HIT : CONTEXT_OTHER) };
      });
    });
  };

  return {
    refresh,
    search,
    context,
    // 索引を更新してから探す。更新に時間がかかるとき（初回）は waitMs で切り上げ、入っている分から返す
    refreshAndSearch: async (query, { waitMs = 1000, ...options } = {}) => {
      let timer;
      await Promise.race([
        refresh().catch((err) => console.error('[search-index] 更新に失敗しました:', err?.message || err)),
        new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
      ]);
      clearTimeout(timer);
      const indexing = progress && { ...progress };
      return { ...(await search(query, options)), indexing };
    },
    close: () => {
      closed = true;
      db.close();
    },
  };
}
