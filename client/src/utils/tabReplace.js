// 閲覧タブが同じ claudeSessionId の tmux タブに置き換えられたとき（サーバーの session_list の replacedTabs:
// [{from: 閉じた閲覧タブの id, to: tmux タブの id}]）のクライアント側の後始末。純粋関数だけ置く
import { applyTabOrder, tabKeyOf } from './tabOrder.js';

// 見ていた閲覧タブが置き換えられたら、置き換え先の tmux タブを返す（それ以外は null＝アクティブタブを変えない）
export function replacedActiveId(activeId, replaced, sessions) {
  if (!activeId || !replaced?.length) return null;
  const hit = replaced.find((r) => r.from === activeId);
  if (!hit) return null;
  const list = sessions || [];
  if (list.some((s) => s.id === activeId)) return null;
  return list.some((s) => s.id === hit.to) ? hit.to : null;
}

// 置き換えた閲覧タブの手元の会話・境界情報のキー（ブリッジ ID）。消すべきものだけ返す
export function replacedTabIds(replaced, sessions) {
  const alive = new Set((sessions || []).map((s) => s.id));
  return [...new Set((replaced || []).map((r) => r.from))].filter((id) => !alive.has(id));
}

// tmux タブを閲覧タブと同じ位置に出すための並び。並びのキーは claudeSessionId 優先なので、
// 閲覧タブのキーが並びにあればそのまま同じ位置に来る。無ければ（D&D したことが無い・新しいタブ）
// サーバーの順（tmux タブは閲覧タブより前）で別の位置に出てしまうので、置き換える直前の並びを保存する。
// 直前の一覧（prevSessions）に閉じた閲覧タブが無ければ（接続し直した直後など）何もしない（null）
export function orderForReplacement(prevSessions, order, replaced) {
  const prev = prevSessions || [];
  const targets = (replaced || []).map((r) => prev.find((s) => s.id === r.from)).filter((s) => s && tabKeyOf(s));
  if (targets.length === 0) return null;
  const current = order || [];
  if (targets.every((s) => current.includes(tabKeyOf(s)))) return null;
  return applyTabOrder(prev, current).map(tabKeyOf);
}
