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

// サイドバーのグループの手動割り当て（sidebarTabGroups.assign）: A が手動グループに入っていれば B も同じグループへ
// （分岐先は分岐元の直下に入れ子で並べるので、別のグループに分かれると入れ子にならない）。
// B に既に割り当てがあれば触らない。変化が無ければ同じ参照を返す
export function carryGroupAssign(state, from, to) {
  const assign = state?.assign || {};
  if (!from || !to || from === to || !assign[from] || assign[to]) return state;
  return { ...state, assign: { ...assign, [to]: assign[from] } };
}

// session_list の forkedFromSessionId（分岐元。サーバーが JSONL の先頭から読む）から、まだ印を引き継いで
// いない分岐先を返す。ブラウザを閉じていた間の分岐は detectSessionSwitches では拾えないので、こちらで拾う。
// 引き継ぎは子ごとに一度だけ（人が子から外した印を毎回付け直さないため）。done は引き継ぎ済みの子の ID の Set。
// 親から先に並べて返す（A→B→C と続けて分岐したとき、B→C を先に当てると B がまだ未指定で C が取りこぼすため。
// 呼び出し側は返した順に当てる）
// field は親を指すフィールド名。既定は `/branch` の forkedFromSessionId で、サイドバーの Fork で起こした子
// （childOfSessionId）にも同じ順序づけで使う（そちらはグループの割り当てだけを引き継ぐ。下の注記）
export function pendingForkInheritances(sessions, done, field = 'forkedFromSessionId') {
  const list = sessions || [];
  const parentOf = new Map();
  for (const s of list) {
    if (s?.claudeSessionId && s[field] && !parentOf.has(s.claudeSessionId)) {
      parentOf.set(s.claudeSessionId, s[field]);
    }
  }
  // 開いているタブの中で辿れる祖先の数（輪になっていても止まる）
  const depthOf = (id) => {
    let depth = 0;
    const seen = new Set([id]);
    for (let p = parentOf.get(id); p && parentOf.has(p) && !seen.has(p); p = parentOf.get(p)) {
      seen.add(p);
      depth++;
    }
    return depth;
  };
  const out = [];
  const seen = new Set();
  for (const s of list) {
    const to = s?.claudeSessionId;
    const from = s?.[field];
    if (!to || !from || from === to || done?.has(to) || seen.has(to)) continue;
    seen.add(to);
    out.push({ from, to, depth: depthOf(to) });
  }
  return out.sort((a, b) => a.depth - b.depth).map(({ from, to }) => ({ from, to }));
}

// サイドバーの Fork で起こした子（childOfSessionId）の引き継ぎ。会話を引き継がない新規セッションなので
// Star・センシティブ指定は付けない（carryMark は「分岐先は元の履歴を丸ごと持つ」ための処理）。
// 親の直下に入れ子にするため、グループの割り当て（carryGroupAssign）だけを引き継ぐ
export function pendingChildInheritances(sessions, done) {
  return pendingForkInheritances(sessions, done, 'childOfSessionId');
}

export const FORK_INHERITED_KEY = 'sidebarForkInherited';
const FORK_INHERITED_MAX = 500;

export function loadForkInherited() {
  try {
    const raw = JSON.parse(localStorage.getItem(FORK_INHERITED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((k) => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

// 古いものから捨てて上限に収める（Set は追加順を保つ）
export function saveForkInherited(done) {
  try {
    const list = [...(done || [])].slice(-FORK_INHERITED_MAX);
    localStorage.setItem(FORK_INHERITED_KEY, JSON.stringify(list));
  } catch {
    // 保存できなくてもその場では効く（次の読み込みでもう一度引き継ぐだけ）
  }
}
