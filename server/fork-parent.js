// `/branch` で分岐したセッションの親（分岐元）の会話 ID を JSONL の先頭から引く。
// 分岐先の JSONL は session-owner・api-request-route の後に元の会話を同じ uuid のまま複製し、
// 複製行に `forkedFrom: {sessionId, messageUuid}` を付ける（v2.1.345 の実測）ので、
// 最初の forkedFrom を持つレコードまで（先頭の数十行）を読めば足りる。親子関係は別ファイルに保存しない。
//
// allSessions() は同期なので、ここは「キャッシュを同期で引く（peek）」と「非同期で埋める（refresh）」に分ける。
// 一度見つかった親は不変なので永続に覚える。見つからなかったものは、最初の会話レコードが forkedFrom を
// 持たなかった（分岐ではない）か、上限の行数を読み切ったら確定し、それ以外（まだ書きかけ）は
// mtime と大きさが変わったときだけ読み直す。
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { createInterface } from 'readline';

const SESSION_ID_RE = /^[\w-]+$/;
const DEFAULT_MAX_LINES = 50;
// 会話のレコード（ここに forkedFrom が無ければ分岐ではない）
const CONVERSATION_TYPES = new Set(['user', 'assistant']);

// JSONL の先頭を読み、{parent, settled} を返す。parent は分岐元の ID（無ければ null）、
// settled は「この先を読んでも変わらない」か
export async function readForkParent(filePath, { maxLines = DEFAULT_MAX_LINES } = {}) {
  const stream = createReadStream(filePath, { encoding: 'utf-8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lines = 0;
  let result = null;
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines++;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        // 書きかけの行
        if (lines >= maxLines) break;
        continue;
      }
      const forkedFrom = record?.forkedFrom?.sessionId;
      if (typeof forkedFrom === 'string' && SESSION_ID_RE.test(forkedFrom)) {
        result = { parent: forkedFrom, settled: true };
        break;
      }
      if (CONVERSATION_TYPES.has(record?.type)) {
        result = { parent: null, settled: true };
        break;
      }
      if (lines >= maxLines) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return result || { parent: null, settled: lines >= maxLines };
}

// ファイル単位のキャッシュ。peek(filePath) は覚えている親（無ければ null）、
// refresh(filePath) は必要なら読み直して、親が変わったら true を返す（同じファイルの並行呼び出しは共有）
export function createForkParentCache({ read = readForkParent, statFile = stat } = {}) {
  // filePath -> {parent, settled, mtimeMs, size}
  const entries = new Map();
  const inFlight = new Map();

  function peek(filePath) {
    return (filePath && entries.get(filePath)?.parent) || null;
  }

  // 分岐を検知した経路（watcher の onForked）から親を先に入れておく（読み直しを待たずに入れ子にするため）
  function set(filePath, parent) {
    if (!filePath || typeof parent !== 'string' || !SESSION_ID_RE.test(parent)) return;
    entries.set(filePath, { parent, settled: true, mtimeMs: null, size: null });
  }

  async function doRefresh(filePath) {
    const before = entries.get(filePath);
    if (before?.settled) return false;
    let st;
    try {
      st = await statFile(filePath);
    } catch {
      // まだ無い（付け替え直後）・消えた。次の呼び出しで見直す
      return false;
    }
    if (before && before.mtimeMs === st.mtimeMs && before.size === st.size) return false;
    let found;
    try {
      found = await read(filePath);
    } catch {
      return false;
    }
    // 読んでいる間に set() で埋まっていたらそちらを使う
    const current = entries.get(filePath);
    if (current?.settled) return false;
    entries.set(filePath, { parent: found.parent, settled: found.settled, mtimeMs: st.mtimeMs, size: st.size });
    return (current?.parent || null) !== found.parent;
  }

  function refresh(filePath) {
    if (!filePath) return Promise.resolve(false);
    if (entries.get(filePath)?.settled) return Promise.resolve(false);
    let p = inFlight.get(filePath);
    if (!p) {
      p = doRefresh(filePath).finally(() => inFlight.delete(filePath));
      inFlight.set(filePath, p);
    }
    return p;
  }

  return { peek, set, refresh, clear: () => entries.clear() };
}

// 付け替え（`/branch`・`/clear`）で分岐元を開き直すか、開くならどう開くか。
// 分岐（複製行の forkedFrom.sessionId が付け替え前の ID と同じ）のときだけ開く。`/clear` の新しい会話には
// 複製行が無いので onForked 自体が呼ばれないが、呼ばれても元の ID と食い違えば開かない。
// 同じ claudeSessionId のタブ（種類を問わない）が既にあれば開かない（null）。
// 開くなら既定は 'tmux'（新しい window で claude --resume）。分岐元がどこかで起動中なら resume すると
// claude が 2 本立つので 'readonly'（閲覧タブ）。running は起動中セッション（{sessionId}）の配列
export function shouldOpenForkParent({ forkedFromId, previousId, sessions, running }) {
  if (!forkedFromId || !previousId || forkedFromId !== previousId) return null;
  if ((sessions || []).some((s) => s?.claudeSessionId === forkedFromId)) return null;
  return (running || []).some((r) => r?.sessionId === forkedFromId) ? 'readonly' : 'tmux';
}

// tmux の target（`session:window.pane`）からセッション名を取り出す。launchInTmuxWindow が受け付ける形
// （英数・`.`・`-`・`_`、64 文字まで）でなければ null（既定の選び方に任せる）
export function tmuxSessionNameOf(target) {
  if (typeof target !== 'string') return null;
  const idx = target.lastIndexOf(':');
  const name = idx > 0 ? target.slice(0, idx) : null;
  return name && /^[\w.-]{1,64}$/.test(name) ? name : null;
}

// 分岐元を開き直す本体。既定で tmux の新しい window で `claude --resume <分岐元>` を起こして tmux タブにし、
// tmux が使えない・window を作る前に失敗したときは閲覧タブで開く。外との出入りは deps で受ける（テストで差し替える）:
//   listSessions() 今のタブ / listRunning() 起動中セッション / resolveCwd({cwd, claudeSessionId, projectDir}) /
//   resumeInTmux({claudeSessionId, cwd, tmuxSession, windowName, onWindowCreated}) → pane /
//   openTmuxTab({paneId, name, cwd, target, claudeSessionId, status}) → session / openReadonlyTab({...}) → session /
//   onChange() タブが増えた・状態が変わった / onResumed(pane, {claudeSessionId, cwd}) / notifyError(message) / log(message) /
//   sessionCwd({claudeSessionId, projectDir}) 分岐元の JSONL に書かれた cwd（無ければ null）/
//   resumeEnabled（false なら tmux で起こさず閲覧タブ。E2E の fixture サーバーが本物の tmux を触らないための口）
// 同じ分岐元への open は、前のものが終わる（tmux なら window ができてタブが立つ）までまとめて捨てる
export function createForkParentOpener(deps) {
  const inFlight = new Set();
  const log = deps.log || ((m) => console.error(m));
  const notifyError = deps.notifyError || (() => {});
  const onChange = deps.onChange || (() => {});
  const hasTab = (id) => deps.listSessions().some((s) => s?.claudeSessionId === id);

  function openReadonly(id, child, projectDir) {
    try {
      // 分岐先のタブ名は分岐直前の会話のタイトルなので、分岐元にもそれを使う（以後は定期更新に任せる）
      const tab = deps.openReadonlyTab({ name: child?.name, cwd: child?.cwd, claudeSessionId: id, projectDir });
      onChange();
      return { mode: 'readonly', tab };
    } catch (e) {
      log(`fork: 分岐元 ${id} を閲覧タブで開けませんでした: ${e.message}`);
      return null;
    }
  }

  async function resumeTmux(id, child, projectDir) {
    const name = child?.name || null;
    // 分岐先が tmux タブならそのペインのある tmux セッションに並べる（無ければ既定の選び方）
    const tmuxSession = child?.type === 'tmux' ? tmuxSessionNameOf(child.target) : null;
    let tab = null;
    try {
      // 起動先は分岐元の JSONL に書かれた cwd を優先する（`claude --resume` は cwd から作った置き場で会話を探すので、
      // JSONL の置き場と食い違う cwd では見つからない）。読めなければ分岐先の cwd
      let cwd = null;
      try {
        cwd = (await deps.sessionCwd?.({ claudeSessionId: id, projectDir })) || null;
      } catch (e) {
        log(`fork: 分岐元 ${id} の cwd を読めませんでした: ${e.message}`);
      }
      cwd = cwd || child?.cwd || null;
      if (cwd) cwd = (await deps.resolveCwd({ cwd, claudeSessionId: id, projectDir })).cwd;
      // 待っている間に分岐元のタブが開かれていたら起こさない
      if (hasTab(id)) return null;
      const pane = await deps.resumeInTmux({
        claudeSessionId: id,
        cwd,
        tmuxSession,
        windowName: name,
        onWindowCreated: (p) => {
          tab = deps.openTmuxTab({
            paneId: p.paneId,
            name: name || p.windowName,
            cwd,
            target: p.target,
            claudeSessionId: id,
            // 監視は分岐先と同じ置き場で張る（cwd から作るとずれ得るため）
            projectDir,
            status: 'starting',
          });
          onChange();
        },
      });
      deps.onResumed?.(pane, { claudeSessionId: id, cwd });
      return { mode: 'tmux', tab };
    } catch (e) {
      log(`fork: 分岐元 ${id} を tmux で再開できませんでした: ${e.message}`);
      if (tab) {
        // タブを開いた後の失敗はタブ側（赤い状態ドット）で見せる
        if (tab.claudePid == null) {
          tab.status = 'failed';
          onChange();
        }
        notifyError(`分岐元 ${id.slice(0, 8)} を tmux で再開できませんでした: ${e.message}`);
        return { mode: 'tmux', tab, error: e };
      }
      const fallback = hasTab(id) ? null : openReadonly(id, child, projectDir);
      notifyError(
        `分岐元 ${id.slice(0, 8)} を tmux で再開できませんでした${fallback ? '（閲覧タブで開きました）' : ''}: ${e.message}`,
      );
      return fallback;
    }
  }

  // child は分岐先のタブ（name / cwd / type / target を使う）、projectDir は分岐先の JSONL の置き場
  async function open({ forkedFromId, previousId, child, projectDir }) {
    if (!shouldOpenForkParent({ forkedFromId, previousId, sessions: deps.listSessions() })) return null;
    const id = forkedFromId;
    if (inFlight.has(id)) return null;
    inFlight.add(id);
    try {
      let running;
      try {
        running = await deps.listRunning();
      } catch (e) {
        // 起動中か分からないときは resume しない（claude を 2 本立てない）
        log(`fork: 起動中セッションを読めませんでした: ${e.message}`);
        running = null;
      }
      const mode = shouldOpenForkParent({
        forkedFromId,
        previousId,
        sessions: deps.listSessions(),
        running: running || [],
      });
      if (!mode) return null;
      if (mode === 'readonly' || running === null || deps.resumeEnabled === false) {
        return openReadonly(id, child, projectDir);
      }
      return await resumeTmux(id, child, projectDir);
    } finally {
      inFlight.delete(id);
    }
  }

  return { open, isOpening: (id) => inFlight.has(id) };
}
