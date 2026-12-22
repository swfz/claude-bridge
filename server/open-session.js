// 本文中の session ID のクリック（open_session_by_id）。クライアントから来るのは ID だけで、
// cwd・置き場・起動中かどうかはサーバーが調べる。同じセッションの claude を 2 本立てないよう、
// 開いているタブ → tmux で起動中 → tmux 外で起動中 → 停止中（tmux で再開）の順に見る。

const SESSION_ID_RE = /^[\w-]+$/;

// tmux タブは中の claude が終わっても残り、alive も常に true なので、起動中一覧と突き合わせて生死を見る
function isTabRunning(tab, live) {
  if (tab.type !== 'tmux') return true;
  if (tab.status === 'starting') return true;
  return live.some((r) => (r.paneId && r.paneId === tab.paneId) || (r.pid != null && r.pid === tab.claudePid));
}

// 外との出入りは deps で受ける（テストで差し替える）:
//   listSessions() → ブリッジのタブ / listRunning() → 起動中の claude / findSessions(id) → 前方一致の JSONL
//   closeTab(tab) 中の claude が終わった tmux タブを外す
// open の handlers は要求元のクライアント向けの操作:
//   activate(tab) / attach(running, {name, userNamed}) / notify(message)
//   resume({claudeSessionId, name, userNamed, cwd, projectDir}, {onOpened}) onOpened は新しいタブができたら呼ぶ
export function createSessionOpener(deps) {
  // 調べている・再開している最中の ID。タブができるまでの間の連打で 2 本立てないため
  const opening = new Set();

  return async function open(claudeSessionId, { activate, attach, resume, notify }) {
    if (typeof claudeSessionId !== 'string' || !SESSION_ID_RE.test(claudeSessionId)) {
      notify('セッション ID の形式が不正です');
      return;
    }
    const id = claudeSessionId.toLowerCase();
    // 閲覧タブは claude を動かしていないので「開いている」とみなさない（tmux タブができれば置き換わる）
    const tabsOf = () =>
      deps.listSessions().filter((s) => s.alive && s.type !== 'readonly' && s.claudeSessionId === id);
    // 再開中はタブができた時点で 'starting' になるので、連打はそのタブへ移る
    const starting = tabsOf().find((t) => t.status === 'starting');
    if (starting) {
      activate(starting);
      return;
    }
    if (opening.has(id)) return;
    opening.add(id);
    try {
      const [running, found] = await Promise.all([deps.listRunning(), deps.findSessions(id)]);
      const live = running.filter((r) => r.sessionId === id);
      // タブは調べ終わってから見る（その間に別の経路でできていることがある）
      const tabs = tabsOf();
      const opened = tabs.find((t) => isTabRunning(t, live));
      if (opened) {
        activate(opened);
        return;
      }
      // 残っているのは claude が終わったタブだけ。新しいタブができたら外す（同じ会話のタブを並べない）。人が付けた名前は引き継ぐ
      const closeStale = () => tabs.forEach((t) => deps.closeTab(t));
      const session = found.find((s) => s.sessionId.toLowerCase() === id);
      const named = tabs.find((t) => t.userNamed);
      const label = { name: named?.name || session?.title || id.slice(0, 8), userNamed: Boolean(named) };
      const inTmux = live.find((r) => r.paneId);
      if (inTmux) {
        attach(inTmux, label);
        closeStale();
      } else if (live.length > 0) {
        notify(`セッション ${id} は tmux 外で起動中のため、tmux では開けません`);
      } else if (!session) {
        notify(`セッション ${id} が見つかりません`);
      } else {
        await resume(
          { claudeSessionId: session.sessionId, ...label, cwd: session.cwd, projectDir: session.projectDir },
          { onOpened: closeStale },
        );
      }
    } catch (e) {
      notify(`セッション ${id} を開けませんでした: ${e.message}`);
    } finally {
      opening.delete(id);
    }
  };
}
