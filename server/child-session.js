// 「親子関係を持たせた新規セッション」（サイドバーの Fork ボタン）。
// 会話は引き継がず、`claude -w <worktree> -n '<親の claudeSessionId 先頭 8 文字>/<子タイトル>' --session-id <uuid>` を
// 親のペインを割った新しいペインで起こす。親子はこの名前の規則だけで表す（別ファイルに保存しない）ので、
// `/rename` で規則から外れれば親子も外れる。
//
// 名前のパース・表示名・親の解決は child-name.js。親の解決は session_list を組む度に行い、
// fork-parent.js の永続キャッシュには混ぜない（あちらは「親は不変」が前提だが、名前は `/rename` で変わる）
import { randomUUID } from 'crypto';
import { tmuxCommand, WORKTREE_NAME_RE } from './new-session.js';
import { sanitizeChildTitle } from './child-name.js';

const SESSION_ID_RE = /^[\w-]+$/;
const PANE_ID_RE = /^%\d+$/;

// Claude 側に付ける名前（`-n`）
export function childSessionName(parentClaudeSessionId, title) {
  return `${String(parentClaudeSessionId).slice(0, 8)}/${title}`;
}

// worktree 名。`fork-<親8>-<base36 の時刻>`。claude にそのまま渡すので形を検証する
export function childWorktreeName(parentClaudeSessionId, now = Date.now()) {
  const name = `fork-${String(parentClaudeSessionId).slice(0, 8)}-${Math.floor(now).toString(36)}`;
  if (!/^[\w.-]+$/.test(name) || !WORKTREE_NAME_RE.test(name)) throw new Error(`worktree 名が不正です: ${name}`);
  return name;
}

// シェルに打つ 1 行（各値は tmuxCommand → escapeForShell を通る）
export function buildChildCommand({ worktreeName, name, sessionId }) {
  if (!/^[\w.-]+$/.test(worktreeName || '') || !WORKTREE_NAME_RE.test(worktreeName)) {
    throw new Error(`worktree 名が不正です: ${worktreeName}`);
  }
  if (!SESSION_ID_RE.test(sessionId || '')) throw new Error(`Invalid sessionId: ${sessionId}`);
  return tmuxCommand(['-w', worktreeName, '-n', name, '--session-id', sessionId]);
}

// 子のセッションを起こす本体。外との出入りは deps で受ける（テストで差し替える）:
//   getParent(tabId) → {paneId, cwd, claudeSessionId, projectDir} | null（tmux タブだけ。値はサーバー側のもの）
//   resolveCwd({cwd, claudeSessionId, projectDir}) → {cwd} / isGitRepo(cwd) → boolean
//   splitPane({parentPaneId, cwd, command, onPaneCreated}) → pane（{paneId, target}）
//   openTab({paneId, target, cwd, title, rawName, claudeSessionId}) → tab（status: 'starting' の tmux タブ）
//   waitForCwd(sessionId, worktreeName) → 子の worktree の cwd | null（ステータスファイルに書かれるまで待つ）
//   rewatch(tab, cwd, sessionId) 監視を子の worktree の置き場に張り直す / isCurrent(tab) まだ開いているか
//   onChange() / log(message) / uuid() / now()
// spawn の notify(message) は失敗の知らせ（呼び出し側が error / home_error で返す）
export function createChildSessionSpawner(deps) {
  const log = deps.log || ((m) => console.error(m));
  const onChange = deps.onChange || (() => {});
  const uuid = deps.uuid || randomUUID;
  const now = deps.now || Date.now;

  async function spawn({ parentTabId, title }, { notify = () => {} } = {}) {
    const fail = (message, extra = {}) => {
      log(`child: ${message}`);
      notify(message);
      return { ok: false, error: message, ...extra };
    };
    const childTitle = sanitizeChildTitle(title);
    if (!childTitle) return fail('子セッションのタイトルを入れてください');
    const parent = deps.getParent(parentTabId);
    if (!parent || !PANE_ID_RE.test(parent.paneId || '')) {
      return fail('子セッションを起こせるのは tmux のタブだけです');
    }
    // 規則の 8 文字が 16 進でないと入れ子にならない
    if (!/^[0-9a-f]{8}/.test(parent.claudeSessionId || '') || !SESSION_ID_RE.test(parent.claudeSessionId)) {
      return fail('親のセッション ID がまだ分からないため、子セッションを起こせません');
    }
    if (!parent.cwd) return fail('親の作業ディレクトリが分かりません');

    let cwd;
    try {
      cwd = (
        await deps.resolveCwd({
          cwd: parent.cwd,
          claudeSessionId: parent.claudeSessionId,
          projectDir: parent.projectDir,
        })
      ).cwd;
    } catch (e) {
      return fail(`子セッションを起こせませんでした: ${e.message}`);
    }
    if (!(await deps.isGitRepo(cwd))) {
      return fail(`子セッションは worktree を作るので git 管理下でしか起こせません: ${cwd}`);
    }

    const sessionId = uuid();
    const rawName = childSessionName(parent.claudeSessionId, childTitle);
    let worktreeName;
    let command;
    try {
      worktreeName = childWorktreeName(parent.claudeSessionId, now());
      command = buildChildCommand({ worktreeName, name: rawName, sessionId });
    } catch (e) {
      return fail(`子セッションを起こせませんでした: ${e.message}`);
    }

    let tab = null;
    try {
      await deps.splitPane({
        parentPaneId: parent.paneId,
        cwd,
        command,
        onPaneCreated: (pane) => {
          tab = deps.openTab({
            paneId: pane.paneId,
            target: pane.target,
            cwd,
            title: childTitle,
            rawName,
            claudeSessionId: sessionId,
          });
          onChange();
        },
      });
    } catch (e) {
      // ペインを作った後の失敗はタブ側（赤い状態ドット）でも見せる
      if (tab && tab.claudePid == null) {
        tab.status = 'failed';
        onChange();
      }
      return fail(`子セッションを tmux で起こせませんでした: ${e.message}`, { tab });
    }

    // -w の claude は worktree へ移るので、JSONL の置き場は親の cwd から作ったものとずれる。
    // ステータスファイルに子の worktree が書かれるまで待って監視を張り直す
    const worktreeCwd = await deps.waitForCwd(sessionId, worktreeName);
    if (!tab || !deps.isCurrent(tab)) return { ok: true, tab, sessionId };
    if (!worktreeCwd) {
      // 起動しなかった（trust していないディレクトリで -w が即終了した等）
      if (tab.claudePid == null) {
        tab.status = 'failed';
        onChange();
      }
      return fail(`子セッション「${childTitle}」の起動を確認できませんでした（ペインの表示を確かめてください）`, {
        tab,
      });
    }
    tab.cwd = worktreeCwd;
    deps.rewatch(tab, worktreeCwd, sessionId);
    onChange();
    return { ok: true, tab, sessionId, worktreeName, cwd: worktreeCwd };
  }

  return { spawn };
}
