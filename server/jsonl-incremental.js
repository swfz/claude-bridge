import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { getScanStore } from './scan-store.js';

// start（バイト位置）以降の「改行で終わっている行」を、読み込みの塊ごとに {lines, end} で返す。
// end は返した行までを読み終えた位置。末尾の書きかけ行（最後の改行より後ろ）は返さず、end にも含めない。
// 位置を文字列長ではなくバイト数で数える必要があるので、encoding は付けず Buffer で受ける。
export function readLineChunks(filePath, start) {
  return splitLineChunks(createReadStream(filePath, { start }), start);
}

// 上の本体。Buffer を流すもの（展開した圧縮ログなど）なら何でも受ける（codex-files.js と共用）
export async function* splitLineChunks(source, start = 0) {
  let end = start;
  let pending = Buffer.alloc(0);
  for await (const chunk of source) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    const lines = [];
    let index;
    while ((index = pending.indexOf(0x0a)) !== -1) {
      lines.push(pending.subarray(0, index).toString('utf-8'));
      pending = pending.subarray(index + 1);
      end += index + 1;
    }
    if (lines.length > 0) yield { lines, end };
  }
}

// セッション JSONL から「どこにでも現れ得るレコード」を拾うための差分走査。
//
// 先頭 40 行＋末尾 128KB（session-summary.js）では拾えないものは全文を見るしかないが、
// 起動中一覧はホーム表示中 5 秒間隔でポーリングされ、JSONL は数十 MB になり得る。
// そこで「前回読んだオフセット以降だけを読み足す」（subagent-tasks.js の親 JSONL 走査・
// activity-heatmap.js と同じ考え方）。
//
// prefilter(line) で JSON.parse する行を絞り（parse は重い）、collect(record, value, line) で
// value（呼び出し側の集め先。配列や Set）に積む。createValue() が空の集め先を作る。
//
// persist: {kind, version, serialize, deserialize} を渡すと、scan-store.js が開いているときだけ結果を
// SQLite にも残し、再起動後は続きから読む。version は集め方を変えたら上げる。
//
// cacheMax はメモリに置くファイル数。超えたら使っていない順に 1 件ずつ外す（全部捨てると、一覧の対象が
// 上限を超えた途端に毎回ほぼ全件を読み直すことになる。直近 30 日の一覧で約 1000 ファイルある）
export function createIncrementalReader({ prefilter, collect, createValue, persist = null, cacheMax = 5000 }) {
  // filePath -> { mtimeMs, size, offset, value, inFlight }。並びは使った順（末尾が最新）
  const cache = new Map();

  const loadEntry = (filePath, fileInfo) => {
    const saved = persist && getScanStore()?.getScan(persist.kind, persist.version, filePath);
    if (!saved || fileInfo.size < saved.offset) return null;
    return { ...saved, value: persist.deserialize(saved.value), inFlight: null };
  };

  const saveEntry = (filePath, { mtimeMs, size, offset, value }) => {
    if (!persist) return;
    const store = getScanStore();
    store?.putScan(persist.kind, persist.version, filePath, {
      mtimeMs,
      size,
      offset,
      value: persist.serialize(value),
    });
  };

  const handleLine = (line, value) => {
    if (!prefilter(line)) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      // 壊れた行・書き込み途中の行は無視
      return;
    }
    collect(record, value, line);
  };

  // start 以降を読み、取り込む。consumed は「取り込み済みバイト数」＝次回の開始位置の進み分、ok は最後まで読めたか
  const scanFrom = async (filePath, start, value) => {
    let end = start;
    try {
      for await (const chunk of readLineChunks(filePath, start)) {
        for (const line of chunk.lines) handleLine(line, value);
        end = chunk.end;
      }
      return { consumed: end - start, ok: true };
    } catch {
      // 読めなかった分は offset を進めないので次回また読む
      return { consumed: end - start, ok: false };
    }
  };

  // fileStat を渡せば stat を省ける（呼び元が既に取っている場合用）。読めなければ null
  const read = async (filePath, fileStat) => {
    let fileInfo = fileStat;
    if (!fileInfo) {
      try {
        fileInfo = await stat(filePath);
      } catch {
        return null;
      }
    }

    let entry = cache.get(filePath);
    // 走査は stat の時点より先まで読むので、渡された stat が古いだけで「縮んだ」ように見えることがある
    if (fileStat && entry && fileInfo.size < entry.offset) {
      fileInfo = await stat(filePath).catch(() => null);
      if (!fileInfo) return null;
      entry = cache.get(filePath);
    }
    // ファイルが縮んでいたら別物（ローテート・作り直し）なので先頭から読み直す
    if (entry && fileInfo.size < entry.offset) entry = null;
    if (!entry) {
      entry = loadEntry(filePath, fileInfo) || {
        mtimeMs: -1,
        size: -1,
        offset: 0,
        value: createValue(),
        inFlight: null,
      };
    }
    // 入れ直して並びの末尾（最近使った側）に移す
    cache.delete(filePath);
    if (cache.size >= cacheMax) cache.delete(cache.keys().next().value);
    cache.set(filePath, entry);
    if (entry.mtimeMs === fileInfo.mtimeMs && entry.size === fileInfo.size) return entry.value;

    // 起動中一覧と直近一覧が同じ JSONL を同時に読むことがある。並行して同じオフセットから
    // 走査すると二重に積まれるので、走査中は同じ Promise を待たせる
    if (entry.inFlight) return entry.inFlight;

    entry.inFlight = (async () => {
      try {
        if (fileInfo.size > entry.offset) {
          const { consumed, ok } = await scanFrom(filePath, entry.offset, entry.value);
          entry.offset += consumed;
          // 途中で読めなくなったものを「読み終えた」と記録すると、更新が無い限り欠けたままになる
          if (!ok) return entry.value;
        }
        entry.mtimeMs = fileInfo.mtimeMs;
        entry.size = fileInfo.size;
        saveEntry(filePath, entry);
        return entry.value;
      } finally {
        entry.inFlight = null;
      }
    })();
    return entry.inFlight;
  };

  const clear = () => {
    cache.clear();
    if (persist) getScanStore()?.clearScans(persist.kind);
  };

  return { read, clear };
}
