// 同じ claudeSessionId の閲覧タブと tmux タブが並んだら、閲覧タブを閉じて tmux タブに置き換える。
// tmux タブを作る経路（tmux で再開・ペインに接続・分岐元の自動再開・再起動後の復元・一括再開）が
// 多いので、個々の経路ではなく session_list を配る直前（broadcastSessionList）にまとめて見る。

// 閉じる閲覧タブと、置き換え先の tmux タブ（同じ claudeSessionId の tmux タブが複数あれば先頭）
export function planReadonlyReplacements(sessions) {
  const list = sessions || [];
  const tmuxBySid = new Map();
  for (const s of list) {
    if (s?.type === 'tmux' && s.claudeSessionId && !tmuxBySid.has(s.claudeSessionId)) {
      tmuxBySid.set(s.claudeSessionId, s);
    }
  }
  const out = [];
  for (const s of list) {
    if (s?.type !== 'readonly' || !s.claudeSessionId) continue;
    const to = tmuxBySid.get(s.claudeSessionId);
    if (to && to.id !== s.id) {
      out.push({
        from: s.id,
        to: to.id,
        claudeSessionId: s.claudeSessionId,
        // 人が付けた名前は tmux タブへ引き継ぐ（tmux タブ側が人の名前を持っていなければ）
        carryName: s.userNamed && !to.userNamed ? s.name : null,
      });
    }
  }
  return out;
}

// 置き換えを実行する。閲覧タブを閉じる手順は close_readonly_session と同じ（監視を止めてタブを外す）。
// 外との出入りは deps で受ける: stopWatching(id) / removeReadonly(id) / getTmuxTab(id) / log(message)
export function applyReadonlyReplacements(plan, deps) {
  for (const { from, to, claudeSessionId, carryName } of plan || []) {
    deps.stopWatching(from);
    deps.removeReadonly(from);
    if (carryName) {
      const tab = deps.getTmuxTab(to);
      if (tab) {
        tab.name = carryName;
        tab.userNamed = true;
      }
    }
    deps.log?.(`tab ${from}: ${claudeSessionId} が tmux タブ ${to} で開かれたので閲覧タブを閉じる`);
  }
}

// 置き換えの記録（from → to）。session_list に載せ、クライアントは「見ていた閲覧タブ」を tmux タブへ移す・
// 閲覧タブの手元の会話を捨てるのに使う。接続し直したクライアント（再起動後の復元で置き換えたものも）にも
// 届くよう直近の分を持ち、配るのは置き換え先のタブが今もあるものだけ
export function createReplacementLog({ max = 50 } = {}) {
  let entries = [];
  return {
    record(list) {
      if (!list?.length) return;
      const fresh = list.map(({ from, to }) => ({ from, to }));
      const froms = new Set(fresh.map((e) => e.from));
      entries = [...entries.filter((e) => !froms.has(e.from)), ...fresh].slice(-max);
    },
    list(sessions) {
      const ids = new Set((sessions || []).map((s) => s?.id));
      return entries.filter((e) => ids.has(e.to) && !ids.has(e.from));
    },
  };
}
