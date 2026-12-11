// `/branch`・`/clear` で、同じブリッジのタブの claudeSessionId が A から B に変わったときの引き継ぎ。
// Star・センシティブ指定は claudeSessionId をキーに localStorage へ保存しているので、何もしないと
// B になった時点で外れる。変化が無ければ同じ参照を返す。タブの並び・グループの割り当ての A のキーは
// 置き換えない（分岐元 A を別のタブとして開き直したときに A のタブが使うため）

// 前回の session_list（ブリッジ ID → claudeSessionId）と今回を比べ、A→B（どちらも非 null）の変化を返す。
// null → ID（起動直後に解決した）や ID → null は切り替えではないので数えない。
// next は次回の比較用（今回 claudeSessionId を持つタブだけ）
export function detectSessionSwitches(prev, sessions) {
  const next = new Map();
  const switches = [];
  for (const s of sessions || []) {
    if (!s?.id || !s.claudeSessionId) continue;
    next.set(s.id, s.claudeSessionId);
    const before = prev?.get(s.id);
    if (before && before !== s.claudeSessionId) switches.push({ bridgeId: s.id, from: before, to: s.claudeSessionId });
  }
  return { next, switches };
}

// Star・センシティブ指定: A に付いていれば B にも付ける（A は残す）。
// 分岐先は元の履歴を丸ごと持つので、共有モードで隠す指定を外すと元の会話が見えてしまうため
export function carryMark(list, from, to) {
  const items = list || [];
  if (!from || !to || from === to || !items.includes(from) || items.includes(to)) return items;
  const idx = items.indexOf(from);
  return [...items.slice(0, idx + 1), to, ...items.slice(idx + 1)];
}
