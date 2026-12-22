import { clearSessionScanCache, readSessionScan } from './session-scan.js';

// 全文の差分走査（session-scan.js）の結果のうち、公開した Artifact とタイトルを返す。

// セッション JSONL に現れた publish の生リスト（出現順・重複排除はしない）。
// fileStat を渡せば stat を省ける（呼び元が既に取っている場合用）。
export async function readSessionArtifacts(filePath, fileStat) {
  return (await readSessionScan(filePath, fileStat))?.artifacts || [];
}

// `/rename` で付けた最新のタイトル（無ければ ''）
export async function readSessionCustomTitle(filePath, fileStat) {
  return (await readSessionScan(filePath, fileStat))?.customTitle || '';
}

// `/rename` のタイトルと自動のタイトル（ai-title。何度か書かれるので最後のもの）。無ければ ''
export async function readSessionTitles(filePath, fileStat) {
  const value = await readSessionScan(filePath, fileStat);
  return { customTitle: value?.customTitle || '', aiTitle: value?.aiTitle || '' };
}

// テスト用（同じパスに別内容を書くケースがあるのでキャッシュを捨てられるようにする）
export function clearSessionArtifactsCache() {
  clearSessionScanCache();
}
