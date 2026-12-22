import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'fs';
import { dirname } from 'path';
import { DatabaseSync } from 'node:sqlite';

// 走査結果の永続キャッシュ（SQLite）。再起動のたびに数 GB の JSONL を読み直さないために置く。
// 中身はすべて JSONL と gh から作り直せるので、壊れた・開けない・書けないときは黙ってメモリだけの動作に戻す
// （このモジュールのメソッドは throw しない）。
//
// 開くのは index.js だけ（openScanStore）。import しただけでは開かないので、テストや単発のスクリプトが
// 利用者の ~/.claude-bridge に書くことはない。

// テーブルの形を変えたら上げる（中身を捨てて作り直す）
const SCHEMA_VERSION = 1;
const OPEN_ATTEMPTS = 10;

const SCHEMA = `
  CREATE TABLE scans (
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    version INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (kind, path)
  ) WITHOUT ROWID;
  CREATE TABLE pr_states (url TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
`;

// SQLite のファイルを 0600 で開き、版が違えば作り直す。search-index.js と共用。
// -wal / -shm は本体の権限を引き継ぐので、本体を先に 0600 で作っておく
export function openDatabase(file, { version, schema, tables }) {
  mkdirSync(dirname(file), { recursive: true });
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  // WAL への切り替えは busy_timeout が効かず、2 つのサーバーが同時に新しい DB を開くと片方が失敗する。少し待ってやり直す
  for (let attempt = 1; ; attempt++) {
    const db = new DatabaseSync(file);
    try {
      prepareDatabase(db, { version, schema, tables });
      return db;
    } catch (err) {
      db.close();
      if (attempt >= OPEN_ATTEMPTS || !/locked|busy/i.test(err?.message || '')) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function prepareDatabase(db, { version, schema, tables }) {
  // 同じデータディレクトリを使うサーバーが 2 つ動いていることがある。同期 API なので待つのは短く
  db.exec('PRAGMA busy_timeout = 200; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  const isCurrent = () => db.prepare('PRAGMA user_version').get().user_version === version;
  if (isCurrent()) return;
  db.exec('BEGIN IMMEDIATE');
  // ロックを待つ間に、もう一方が作り終えていることがある
  if (!isCurrent()) {
    for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(schema);
    db.exec(`PRAGMA user_version = ${version}`);
  }
  db.exec('COMMIT');
}

export function createScanStore(file) {
  const db = openDatabase(file, { version: SCHEMA_VERSION, schema: SCHEMA, tables: ['scans', 'pr_states'] });
  const sql = {
    getScan: db.prepare('SELECT mtime_ms, size, offset, value FROM scans WHERE kind = ? AND path = ? AND version = ?'),
    putScan: db.prepare('INSERT OR REPLACE INTO scans VALUES (?, ?, ?, ?, ?, ?, ?)'),
    clearScans: db.prepare('DELETE FROM scans WHERE kind = ?'),
    paths: db.prepare('SELECT DISTINCT path FROM scans'),
    deletePath: db.prepare('DELETE FROM scans WHERE path = ?'),
    getPr: db.prepare('SELECT state FROM pr_states WHERE url = ?'),
    putPr: db.prepare('INSERT OR REPLACE INTO pr_states VALUES (?, ?)'),
    clearPrs: db.prepare('DELETE FROM pr_states'),
  };
  let warned = false;
  const attempt = (fn, fallback) => {
    try {
      return fn();
    } catch (err) {
      // 5 秒ごとのポーリングから呼ばれるので、ログは最初の 1 回だけ
      if (!warned) console.error('[scan-store] キャッシュを読み書きできません:', err?.message || err);
      warned = true;
      return fallback;
    }
  };

  return {
    // → {mtimeMs, size, offset, value} | null
    getScan: (kind, version, path) =>
      attempt(() => {
        const row = sql.getScan.get(kind, path, version);
        if (!row) return null;
        return { mtimeMs: row.mtime_ms, size: row.size, offset: row.offset, value: JSON.parse(row.value) };
      }, null),
    // 位置と値は 1 行で書く（ずれると追記分を二重に数える）
    putScan: (kind, version, path, { mtimeMs, size, offset, value }) =>
      attempt(() => {
        sql.putScan.run(kind, path, version, mtimeMs, size, offset, JSON.stringify(value));
      }),
    clearScans: (kind) => attempt(() => void sql.clearScans.run(kind)),
    getPrState: (url) => attempt(() => sql.getPr.get(url)?.state ?? null, null),
    putPrState: (url, state) => attempt(() => void sql.putPr.run(url, state)),
    clearPrStates: () => attempt(() => void sql.clearPrs.run()),
    // 消えた JSONL の行を落とす
    prune: (exists = existsSync) =>
      attempt(() => {
        const gone = sql.paths.all().filter(({ path }) => !exists(path));
        for (const { path } of gone) sql.deletePath.run(path);
        return gone.length;
      }, 0),
    close: () => attempt(() => db.close()),
  };
}

let current = null;

// 今開いている store。開いていなければ null（呼び出し側はメモリだけで動く）
export const getScanStore = () => current;

export function openScanStore(file) {
  closeScanStore();
  try {
    current = createScanStore(file);
  } catch (err) {
    console.error(
      `[scan-store] ${file} を開けないのでメモリだけで動きます（消せば作り直します）:`,
      err?.message || err,
    );
  }
  return current;
}

export function closeScanStore() {
  current?.close();
  current = null;
}
