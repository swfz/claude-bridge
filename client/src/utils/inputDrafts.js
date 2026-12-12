// 入力欄（InputBar）の書きかけと添付の置き場。InputBar は key={draftKey}（ブリッジ ID）でタブ切替のたびに
// remount されるため、state ではなくモジュールレベルに置く。閲覧タブが tmux タブに置き換えられて
// ブリッジ ID が変わったときは migrateDraft(from, to) で付け替える

// タブ（セッション）ごとの書きかけテキスト
export const drafts = new Map();

// タブごとの添付（{id, name, size, type, status: 'uploading'|'done'|'error', path, error, previewUrl}）。
// アップロード中にタブを切り替えても完了を書き込めるよう、ここを更新して購読者（useSyncExternalStore）に知らせる
const attachmentsByKey = new Map();
const attachmentListeners = new Set();
const NO_ATTACHMENTS = [];
// 付け替えた古いキー → 新しいキー。付け替える前に始めたアップロードの完了を新しいキーへ届けるため
const movedKeys = new Map();

function currentKey(key) {
  let k = key;
  // 付け替えが続いても（A→B→C）辿れるよう、輪にならない範囲で追う
  for (let i = 0; i < 10 && movedKeys.has(k); i++) k = movedKeys.get(k);
  return k;
}

export function getAttachments(key) {
  return attachmentsByKey.get(key) || NO_ATTACHMENTS;
}

export function setAttachments(key, updater) {
  const next = updater(getAttachments(key));
  if (next.length > 0) attachmentsByKey.set(key, next);
  else attachmentsByKey.delete(key);
  attachmentListeners.forEach((listener) => listener());
}

export function subscribeAttachments(listener) {
  attachmentListeners.add(listener);
  return () => attachmentListeners.delete(listener);
}

// 外した・送ったあとに届いた結果は捨てる（id が残っているものだけ更新する）。
// 付け替えた後に届いた結果は新しいキーの方へ書く
export function patchAttachment(key, id, patch) {
  setAttachments(currentKey(key), (list) => list.map((a) => (a.id === id ? { ...a, ...patch } : a)));
}

// from（閉じた閲覧タブ）の書きかけと添付を to（置き換え先の tmux タブ）へ移す。
// 移し先に本文があれば上書きしない。添付は移し先の後ろに足す（サムネイルの object URL はそのまま使うので revoke しない）
export function migrateDraft(from, to) {
  if (!from || !to || from === to) return;
  movedKeys.set(from, to);
  if (drafts.has(from)) {
    const text = drafts.get(from);
    if (!drafts.get(to) && text) drafts.set(to, text);
    drafts.delete(from);
  }
  const moving = attachmentsByKey.get(from);
  if (moving?.length) {
    attachmentsByKey.delete(from);
    setAttachments(to, (list) => [...list, ...moving]);
  }
}
