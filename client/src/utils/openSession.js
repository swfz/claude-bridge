// セッション詳細の「開く」。「開いていればそのタブ / tmux ペインがあれば接続 / 無ければ閲覧」の順で開く
// （起動中かどうかは running_sessions で引く）。ホームと Analytics で共用する
export function openSessionTarget(target, { sessions, runningSessions, onSelectTab, onAttachTmux, onOpenReadonly }) {
  const openTab = (sessions || []).find((t) => t.alive && t.claudeSessionId === target.sessionId);
  if (openTab) return onSelectTab(openTab.id);
  const running = (runningSessions || []).find((r) => r.sessionId === target.sessionId);
  if (running?.paneId) {
    return onAttachTmux({
      paneId: running.paneId,
      name: running.title || target.title || running.name || running.sessionId.slice(0, 8),
      cwd: running.cwd,
      target: running.tmuxTarget,
      claudePid: running.pid,
      claudeSessionId: running.sessionId,
      status: running.status,
    });
  }
  return onOpenReadonly({
    claudeSessionId: target.sessionId,
    name: target.title || target.sessionId.slice(0, 8),
    cwd: target.cwd,
    projectDir: target.projectDir,
  });
}
