import { exec } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import { readStatusByPid } from './claude-session-meta.js';
import { findLiveSessionsByPaneIds, mapPaneIdsToPids, readLivePids } from './running-sessions.js';
import { cwdToProjectDir } from './jsonl-utils.js';
import { assertValidChoiceKeys, sanitizeChoiceText, CHOICE_KEY_DELAY_MS } from './choice-keys.js';
import { hasInsertIndicator, isVimEditorEnabled, isVimNormalMode, wasInsertKeyTyped } from './vim-mode.js';
import { checkVimInsert } from './format-drift.js';
import { parseBtwOverlay, createBtwEscapeGuard, closeBtwOverlayBeforeInput } from './btw-overlay.js';

const execAsync = promisify(exec);

// claude コマンド判定（macOS ではシンボリックリンク解決によりバージョン番号が表示される）
function isClaudeCommand(command) {
  if (command === 'claude') return true;
  // macOS: symlink 先の実バイナリ名がバージョン番号 (例: "2.1.100")
  // 他ツールでも同名バイナリがあれば誤検出するが、実際にはほぼない
  return /^\d+\.\d+\.\d+$/.test(command);
}

// tmux ペイン情報を取得し、Claude を実行中のペインだけ返す
export async function listClaudeTmuxPanes() {
  try {
    const { stdout } = await execAsync(
      'tmux list-panes -a -F "#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}\t#{session_name}:#{window_index}.#{pane_index}\t#{window_name}\t#{session_name}"',
    );
    return stdout
      .trim()
      .split('\n')
      .filter((line) => line)
      .map((line) => {
        const [paneId, panePid, command, cwd, target, windowName, sessionName] = line.split('\t');
        return { paneId, panePid, command, cwd, target, windowName, sessionName };
      })
      .filter((p) => isClaudeCommand(p.command));
  } catch {
    return [];
  }
}

// tmux サーバーが応答するか。listClaudeTmuxPanes() は失敗を [] に潰すので、
// 「ペインが無い」と「tmux ごと居ない（終了処理中・未起動）」を区別したいときに使う
export async function isTmuxServerRunning() {
  try {
    await execAsync('tmux list-sessions -F "#{session_name}"');
    return true;
  } catch {
    return false;
  }
}

// tmux ペインにテキストを送信
function validatePaneId(paneId) {
  // tmux pane ID は %<数字> の形式
  if (!/^%\d+$/.test(paneId)) {
    throw new Error(`Invalid paneId format: ${paneId}`);
  }
}

// tmux セッション名のバリデーション（シェルに渡すためインジェクション対策）
// tmux のセッション名は英数・ハイフン・アンダースコア・ドット・コロンのみ許可
export function validateSessionName(name) {
  if (typeof name !== 'string' || !/^[\w.:-]+$/.test(name)) {
    throw new Error(`Invalid tmux session name: ${name}`);
  }
}

// 本文を送ってから確定用の Enter を送るまでの間隔。
// 本文（複数行や末尾の \r を含む）と Enter を続けて送ると Claude Code の TUI が
// 一連の入力を「貼り付け」として扱い、Enter まで改行として入力欄に残る（送信されない）。
// session.js の ENTER_DELAY_MS と同じ理由で、Enter だけ少し遅らせる
const ENTER_DELAY_MS = 120;

export async function sendKeysToPane(paneId, text) {
  validatePaneId(paneId);
  try {
    // 末尾の改行は確定用の Enter に置き換える（呼び出し側が body + '\r' で渡してくる）
    const body = String(text).replace(/[\r\n]+$/, '');
    await execAsync(`tmux send-keys -t ${paneId} -l ${escapeForShell(body)}`);
    await delay(ENTER_DELAY_MS);
    await execAsync(`tmux send-keys -t ${paneId} Enter`);
  } catch (e) {
    console.error(`Failed to send keys to pane ${paneId}:`, e.message);
  }
}

// 形式のずれ（format-drift.js）を受け取る先。index.js が記録係につなぐ
let tmuxDriftHandler = null;
export function setTmuxDriftHandler(fn) {
  tmuxDriftHandler = fn;
}

// vim モードの入力欄が NORMAL のままなら `i` で INSERT に戻す（送った本文がコマンドとして食われるため）。
// 判定できない・失敗したときは何もしない（本文の送信は止めない）
const INSERT_MODE_DELAY_MS = 80;
// `i` の後に -- INSERT -- が見えなかったとき、描き直しの遅れでないことを確かめるために待つ時間
const INSERT_RECHECK_MS = 300;

// `i` を送った後の画面を確かめる。
// - `i` が文字として入力欄に入っていたら（表示が無いだけで実は INSERT だった）、BSpace で消す。
//   消さないと本文が `i/command` のように化けて送られる
// - -- INSERT -- が出ていなければ onDrift に知らせる（TUI の vim 表示が変わった目印。format-drift.js の vim_insert）
async function verifyInsertMode(paneId, before, onDrift) {
  let screen = await capturePane(paneId);
  let typed = wasInsertKeyTyped(before, screen);
  if (!typed && !hasInsertIndicator(screen)) {
    await delay(INSERT_RECHECK_MS);
    screen = await capturePane(paneId);
    typed = wasInsertKeyTyped(before, screen);
  }
  if (typed) {
    await execAsync(`tmux send-keys -t ${paneId} BSpace`);
    await delay(INSERT_MODE_DELAY_MS);
    console.log(`tmux ${paneId}: 入力欄は INSERT だったので、打ち込まれた i を消しました`);
  }
  const drift = checkVimInsert(screen);
  if (drift) onDrift?.(drift, screen);
}

// screen を渡すと画面を読み直さずにそれで判定する（直前に読んだ画面を使い回すため）
export async function ensureInsertMode(
  paneId,
  { vimEnabled = isVimEditorEnabled, onDrift = null, screen: given = null } = {},
) {
  validatePaneId(paneId);
  try {
    if (!(await vimEnabled())) return false;
    const screen = given ?? (await capturePane(paneId));
    if (!isVimNormalMode(screen)) return false;
    await execAsync(`tmux send-keys -t ${paneId} -l i`);
    await delay(INSERT_MODE_DELAY_MS);
    console.log(`tmux ${paneId}: -- INSERT -- が見えないので i を送りました`);
    await verifyInsertMode(paneId, screen, onDrift).catch((e) =>
      console.error(`Failed to verify vim INSERT mode of pane ${paneId}:`, e.message),
    );
    return true;
  } catch (e) {
    console.error(`Failed to check vim mode of pane ${paneId}:`, e.message);
    return false;
  }
}

// /btw のオーバーレイを閉じてから入力欄が戻るまでの待ち
export const BTW_CLOSE_DELAY_MS = 300;

// ブリッジが Escape を送ってから次の Escape を送らない間（閉じる遅延＋描き直しの猶予）
export const BTW_ESCAPE_COOLDOWN_MS = 1_000;

// 本文を送る前の下ごしらえ。/btw のオーバーレイが開いていれば Escape で閉じ（開いたままだと
// 普通の文字は捨てられ、c / f / x / tab はホットキーとして食われる）、vim の NORMAL なら INSERT に戻す。
// 閉じる手順は btw-overlay.js の closeBtwOverlayBeforeInput（直前にブリッジが Escape を送っていれば
// 重ねず、閉じたのを読み直して確かめる）。
// waitingFor は呼び出し時の値。選択肢プロンプト待ち（input needed / permission prompt）は入力欄も
// オーバーレイも出ていないので何もしない。dialog open（TUI のモーダル）は /btw のときだけ閉じ、
// それ以外のモーダルでは従来どおり何もしない。
// 戻り値: 'none'（開いていなかった）/ 'closed'（閉じた）/ 'stuck'（閉じられなかった。本文は送らない）
export async function prepareInputInPane(
  paneId,
  {
    waitingFor = null,
    onDrift = null,
    escapeGuard = createBtwEscapeGuard({ cooldownMs: BTW_ESCAPE_COOLDOWN_MS }),
  } = {},
) {
  validatePaneId(paneId);
  if (waitingFor && waitingFor !== 'dialog open') return 'none';
  let screen = null;
  try {
    screen = await capturePane(paneId);
  } catch (e) {
    console.error(`Failed to read screen of pane ${paneId}:`, e.message);
  }
  const result = await closeBtwOverlayBeforeInput({
    screen,
    readScreen: () => capturePane(paneId),
    sendEscape: () => execAsync(`tmux send-keys -t ${paneId} Escape`),
    guard: escapeGuard,
    closeDelayMs: BTW_CLOSE_DELAY_MS,
    sleep: delay,
  });
  if (result.state === 'stuck') {
    console.error(`tmux ${paneId}: /btw のオーバーレイを閉じられなかったので、本文は送らずに捨てます`);
    return 'stuck';
  }
  if (result.state === 'closed') console.log(`tmux ${paneId}: /btw のオーバーレイが開いていたので閉じてから送ります`);
  if (waitingFor && result.state !== 'closed') return result.state;
  // 閉じた後に読み直した画面を vim の判定に使い回す
  await ensureInsertMode(paneId, { onDrift, screen: result.screen });
  return result.state;
}

// 選択肢プロンプト用の生キー送信。sendKeysToPane と違い Enter を勝手に付けないので、
// 数字キー1つ（＝選択の確定/トグル）や Escape（キャンセル）をそのまま送れる。
// tmux の send-keys はキー名（Enter / Escape / Tab ...）をそのまま解釈できる。
export async function sendChoiceKeysToPane(paneId, keys) {
  validatePaneId(paneId);
  const list = assertValidChoiceKeys(keys);
  for (const [i, key] of list.entries()) {
    if (i > 0) await delay(CHOICE_KEY_DELAY_MS);
    // 数字は -l でリテラル送信（tmux のキー名として解釈されるのを避ける）
    const arg = /^[0-9]$/.test(key) ? `-l ${escapeForShell(key)}` : key;
    await execAsync(`tmux send-keys -t ${paneId} ${arg}`);
  }
}

// 自由入力（"Type something"）用。テキストをリテラルで送るだけで Enter は付けない
export async function sendChoiceTextToPane(paneId, text) {
  validatePaneId(paneId);
  const body = sanitizeChoiceText(text);
  if (!body) return;
  await execAsync(`tmux send-keys -t ${paneId} -l ${escapeForShell(body)}`);
}

// ペインの現在の画面テキストを取得（scrollback 行数を指定すると遡れる）
export async function capturePane(paneId, { scrollback = 0 } = {}) {
  validatePaneId(paneId);
  const range = scrollback > 0 ? ` -S -${Math.min(2000, scrollback)}` : '';
  const { stdout } = await execAsync(`tmux capture-pane -t ${paneId} -p${range}`);
  return stdout;
}

export function escapeForShell(str) {
  return "'" + str.replace(/'/g, "'\\''") + "'";
}

// tmux サーバーが動いていないときに作る受け皿セッション名
const FALLBACK_TMUX_SESSION = 'bridge';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// C-u + 再送を試みるまでのポーリング回数（既定 pollMs=250 で約2秒）
const RESEND_AFTER_POLLS = 8;

// プロンプト待ちのシェルとみなすフォアグラウンドのコマンド名（ログインシェルは `-zsh` になる）
const SHELL_COMMANDS = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh']);
const isShellCommand = (command) => SHELL_COMMANDS.has(command.replace(/^-/, ''));

async function paneCurrentCommand(paneId) {
  try {
    const { stdout } = await execAsync(`tmux display-message -p -t ${paneId} '#{pane_current_command}'`);
    return stdout.trim();
  } catch {
    return '';
  }
}

// 新しい window のシェルが rc（zinit/mise/starship 等）を読み終えてプロンプトを出すまで待つ。
// 「画面が空でなく、settleMs の間変化しない」を準備完了とみなす。readyTimeoutMs を過ぎたら
// 諦めて先へ進む（送信後の確認で取りこぼしは拾い直す）。
async function waitForQuietScreen(paneId, { pollMs, settleMs, deadline }) {
  let last = null;
  let stableSince = 0;
  while (Date.now() < deadline) {
    const screen = await capturePane(paneId);
    if (screen !== last) {
      last = screen;
      stableSince = Date.now();
    } else if (screen.trim() && Date.now() - stableSince >= settleMs) {
      return;
    }
    await delay(pollMs);
  }
}

// 本文を送り、画面にエコーされるまで待つ。見えなければ入力行をクリアして再送する
async function typeUntilEchoed(paneId, sendLiteral, normalizedCommand, { pollMs, deadline }) {
  await sendLiteral();
  let pollsSinceResend = 0;
  while (true) {
    if (Date.now() > deadline) {
      throw new Error('シェルの起動を確認できませんでした（tmux window 内でコマンドが受け付けられません）');
    }
    await delay(pollMs);
    // ペイン幅が狭いとコマンドが折り返されるので、空白を全部除いて比較する
    const screen = await capturePane(paneId);
    if (screen.replace(/\s+/g, '').includes(normalizedCommand)) return;

    pollsSinceResend += 1;
    if (pollsSinceResend >= RESEND_AFTER_POLLS) {
      pollsSinceResend = 0;
      await execAsync(`tmux send-keys -t ${paneId} C-u`);
      await sendLiteral();
    }
  }
}

// 新しい tmux window のシェルにコマンドを打って実行させる。
// 画面のエコーだけでは準備完了と言えない（シェルが読む前でも端末ドライバが先行入力を
// エコーするので、rc の初期化中に Enter まで送ってしまい、取りこぼされることがある）。
// そのため (1) プロンプトが出て画面が落ち着くのを待ってから打ち、(2) Enter の後は
// ペインのフォアグラウンドがシェル以外に変わったかで起動を確かめ、
// シェルのままなら画面を見て Enter の再送／本文の打ち直しをする。
export async function sendCommandWhenShellReady(
  paneId,
  command,
  { pollMs = 250, timeoutMs = 20000, settleMs = 700, readyTimeoutMs = 8000, startCheckMs = 1500 } = {},
) {
  validatePaneId(paneId);
  const escapedCommand = escapeForShell(command);
  const normalizedCommand = command.replace(/\s+/g, '');
  const sendLiteral = () => execAsync(`tmux send-keys -t ${paneId} -l ${escapedCommand}`);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  await waitForQuietScreen(paneId, { pollMs, settleMs, deadline: startedAt + Math.min(readyTimeoutMs, timeoutMs) });

  await typeUntilEchoed(paneId, sendLiteral, normalizedCommand, { pollMs, deadline });
  await execAsync(`tmux send-keys -t ${paneId} Enter`);

  let lastCheck = Date.now();
  while (true) {
    if (Date.now() > deadline) {
      throw new Error('コマンドの起動を確認できませんでした（tmux window 内で Enter が受け付けられません）');
    }
    await delay(pollMs);

    // 落ち着いた時点の値と比べると rc の子プロセス（git 等）を拾って誤判定し得るので、
    // 既知のシェル名かどうかで見る
    const current = await paneCurrentCommand(paneId);
    if (current && !isShellCommand(current)) return;
    if (Date.now() - lastCheck < startCheckMs) continue;
    lastCheck = Date.now();
    // フォアグラウンドが分からないまま打ち直すと、起動済みの claude に本文を送りかねない。
    // 確かめようがないので（従来どおりエコー確認までで）終える
    if (!current) return;

    const normalizedScreen = (await capturePane(paneId)).replace(/\s+/g, '');
    const idx = normalizedScreen.lastIndexOf(normalizedCommand);
    if (idx === -1) {
      // 初期化中に先行入力ごと捨てられた。打ち直す
      await execAsync(`tmux send-keys -t ${paneId} C-u`);
      await typeUntilEchoed(paneId, sendLiteral, normalizedCommand, { pollMs, deadline });
      await execAsync(`tmux send-keys -t ${paneId} Enter`);
    } else if (normalizedScreen.slice(idx + normalizedCommand.length) === '') {
      // 本文は入力行に残ったまま（Enter だけ取りこぼされた）
      await execAsync(`tmux send-keys -t ${paneId} Enter`);
    } else {
      // コマンドの後ろに出力がある＝実行はされた（すぐ終了するコマンドなど）
      return;
    }
  }
}

// `tmux list-sessions -F "#{session_last_attached}\t#{session_name}"` の出力から
// 直近にアタッチされたセッション名を選ぶ。候補がなければ null。
export function pickTargetSession(stdout) {
  // 一度もアタッチされていないセッションは last_attached が空で行頭がタブになるので、
  // 全体を trim() すると先頭行のタブまで消えて名前を取りこぼす
  const rows = (stdout || '')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const [lastAttached, name] = line.split('\t');
      return { name, lastAttached: Number(lastAttached) || 0 };
    })
    .filter((r) => r.name && /^[\w.:-]+$/.test(r.name));

  if (rows.length === 0) return null;
  return rows.sort((a, b) => b.lastAttached - a.lastAttached)[0].name;
}

// window 名。tmux の target 記法（`sess:win.pane`）と衝突しない文字だけにする
export function buildResumeWindowName(claudeSessionId) {
  return `claude-${String(claudeSessionId)
    .replace(/[^\w-]/g, '')
    .slice(0, 8)}`;
}

// 復元時に指定された window 名。制御文字を落として長さを抑える（シェルへは escapeForShell を通す）
function sanitizeWindowName(name) {
  if (typeof name !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64);
  return cleaned.trim() ? cleaned : null;
}

// new-window / new-session の -n はフォーマットとして展開される（tmux 3.7c で実測）。
// `#(cmd)` がコマンド実行になり、`#{...}` も化けるので、`#` を `##` にして字面どおりに付ける
export function escapeTmuxFormat(text) {
  return String(text).replace(/#/g, '##');
}

// tmux に新しい window を作り、そこで `claude --resume <id>` を起動する。
// PTY 直起動（resume_session）と違い、claude は tmux 側のプロセスになるので
// ブリッジを落としても生き続け、ターミナルからも操作できる。
// シェルの準備待ち＋起動確認に数秒かかるので、window ができた時点で onWindowCreated を呼ぶ
// （呼び出し側はそこでタブを開いて「起動中」を見せられる）。
// tmuxSession / windowName は再起動後の一括再開（open-tabs.js）で「元の tmux セッションの元の window 名」で
// 作り直すときだけ渡す。tmuxSession が無ければ作り、tmux サーバーごと無ければそれで立ち上げる。
export async function resumeInTmuxWindow({ claudeSessionId, cwd, onWindowCreated, tmuxSession, windowName }) {
  if (!/^[\w-]+$/.test(claudeSessionId || '')) {
    throw new Error(`Invalid claudeSessionId: ${claudeSessionId}`);
  }
  return launchInTmuxWindow({
    command: `claude --resume ${claudeSessionId}`,
    cwd,
    onWindowCreated,
    tmuxSession,
    windowName: sanitizeWindowName(windowName) || buildResumeWindowName(claudeSessionId),
  });
}

// tmux に新しい window を作り、シェルが整ったら command（シェルに打つ 1 行。引数のエスケープは呼び出し側の責任）を流す。
// resume と新規作成（new_session の launch: 'tmux'）で共用する。
export async function launchInTmuxWindow({
  command: shellCommand,
  cwd,
  onWindowCreated,
  tmuxSession,
  windowName: wanted,
}) {
  const windowName = sanitizeWindowName(wanted) || 'claude';
  const nameArg = escapeForShell(escapeTmuxFormat(windowName));
  const cwdArg = cwd ? ` -c ${escapeForShell(cwd)}` : '';
  const format = "-P -F '#{pane_id}\t#{session_name}:#{window_index}.#{pane_index}'";
  // `:` は target 記法と衝突するので、指定セッション名は英数・`.`・`-`・`_` だけ受け付ける
  const preferred = typeof tmuxSession === 'string' && /^[\w.-]{1,64}$/.test(tmuxSession) ? tmuxSession : null;

  // 直近使ったセッションに window を足す。tmux サーバー自体が無ければ受け皿を作る
  // （new-session の初期 window をそのまま使うので空 window は残らない）。
  let sessionName;
  let createName = preferred || FALLBACK_TMUX_SESSION;
  try {
    const { stdout } = await execAsync('tmux list-sessions -F "#{session_last_attached}\t#{session_name}"');
    if (preferred) {
      const exists = stdout.split('\n').some((line) => line.split('\t')[1] === preferred);
      sessionName = exists ? preferred : null;
    } else {
      sessionName = pickTargetSession(stdout);
    }
  } catch {
    sessionName = null;
  }

  // 末尾の `:` でセッション指定に固定する。素の `-t 0` のような数字だけの
  // セッション名は window index と解釈され「index 0 in use」で失敗する
  const command = sessionName
    ? `tmux new-window -t ${escapeForShell(`${sessionName}:`)} -n ${nameArg}${cwdArg} ${format}`
    : `tmux new-session -d -s ${createName} -n ${nameArg}${cwdArg} ${format}`;

  let stdout;
  try {
    ({ stdout } = await execAsync(command));
  } catch (e) {
    // tmux 自体が無い場合はコマンド全文を見せても意味がないので短く伝える
    if (/tmux: (not found|command not found)/.test(e.message)) {
      throw new Error('tmux コマンドが見つかりません（内蔵の「再開（内蔵）」を使ってください）', { cause: e });
    }
    throw new Error(`tmux window の作成に失敗しました: ${e.message}`, { cause: e });
  }

  const [paneId, target] = stdout.trim().split('\t');
  validatePaneId(paneId);

  const pane = {
    paneId,
    target: target || paneId,
    sessionName: sessionName || createName,
    windowName,
  };
  onWindowCreated?.(pane);

  // シェル経由で流すので rc（mise/nvm 等）を通る。claude を抜けてもペインは残る
  await sendCommandWhenShellReady(paneId, shellCommand);

  return pane;
}

// 親のペインを割って新しいペインを作り、シェルが整ったら command（シェルに打つ 1 行。引数のエスケープは呼び出し側の責任）を
// 流す（サイドバーの Fork ＝ child-session.js）。window は作らない。同じペインを割り続けると幅が半分ずつになって
// 数回で 3 桁幅になるので、割るたびに親の window を tiled に並べ直す。
// launchInTmuxWindow と同じくシェル経由で起こす（rc の mise/nvm を通す）ので、ペインができた時点で onPaneCreated を呼ぶ
export async function splitPaneAndLaunch({ parentPaneId, cwd, command: shellCommand, onPaneCreated }) {
  validatePaneId(parentPaneId);
  const cwdArg = cwd ? ` -c ${escapeForShell(cwd)}` : '';
  const format = "-P -F '#{pane_id}\t#{session_name}:#{window_index}.#{pane_index}'";
  let stdout;
  try {
    ({ stdout } = await execAsync(`tmux split-window -d -t ${parentPaneId}${cwdArg} ${format}`));
  } catch (e) {
    if (/tmux: (not found|command not found)/.test(e.message)) {
      throw new Error('tmux コマンドが見つかりません', { cause: e });
    }
    throw new Error(`tmux のペインを割れませんでした: ${e.message}`, { cause: e });
  }
  const [paneId, target] = stdout.trim().split('\t');
  validatePaneId(paneId);
  try {
    // -t にペインを渡すとそのペインの window が対象になる
    await execAsync(`tmux select-layout -t ${parentPaneId} tiled`);
  } catch (e) {
    // 並べ直せなくても起動は続ける（狭いだけ）
    console.error(`tmux select-layout に失敗しました: ${e.message}`);
  }
  const pane = { paneId, target: target || paneId };
  onPaneCreated?.(pane);
  await sendCommandWhenShellReady(paneId, shellCommand);
  return pane;
}

// 再起動後の復元で、同じ window に戻すペインを割って `claude --resume <id>` を起こす（pane-restore.js）。
// 割れなかったとき（no space for new pane 等）はペインを作る前に投げるので、呼び出し側は新しい window に倒せる
export async function resumeInSplitPane({ claudeSessionId, parentPaneId, cwd, onPaneCreated }) {
  if (!/^[\w-]+$/.test(claudeSessionId || '')) {
    throw new Error(`Invalid claudeSessionId: ${claudeSessionId}`);
  }
  return splitPaneAndLaunch({ parentPaneId, cwd, command: `claude --resume ${claudeSessionId}`, onPaneCreated });
}

const CLAUDE_SESSION_ID_RE = /^[\w-]+$/;

// ブラウザから「claude を終了してペインを閉じる」。paneId（%N）は tmux サーバーを
// 立て直すと振り直されるので、kill の直前にそのペインで今もその claude が動いているかを
// 確かめ、確かめられなければ kill しない（fail-closed）。
// - ペインのフォアグラウンドが claude であること（取れなければ拒否）
// - ステータスファイル（生存 pid）でそのペインを指すセッションが、
//   claudeSessionId があれば sessionId で、無ければ expectedPid（タブの claudePid）で一致すること。
//   どちらも無ければ照合できないので拒否する（前景コマンドだけでは別の claude を殺し得る）
// - ps が使えず生存判定できない環境では拒否する
// 戻り値は照合に通ったセッションメタ（{pid, sessionId, ...}）。呼び出し側が閉じるタブの特定に使う。
// findSessions / readPids はテストから差し替えられるようにしている。
export async function killClaudePane(
  { paneId, claudeSessionId, expectedPid } = {},
  { findSessions = findLiveSessionsByPaneIds, readPids = readLivePids } = {},
) {
  validatePaneId(paneId);
  if (claudeSessionId != null && (typeof claudeSessionId !== 'string' || !CLAUDE_SESSION_ID_RE.test(claudeSessionId))) {
    throw new Error(`Invalid claudeSessionId: ${claudeSessionId}`);
  }
  if (expectedPid != null && !Number.isInteger(expectedPid)) {
    throw new Error(`Invalid expectedPid: ${expectedPid}`);
  }
  if (!claudeSessionId && expectedPid == null) {
    throw new Error('セッション ID も pid も分からないため、別の claude を終了しないよう中止しました');
  }

  const command = await paneCurrentCommand(paneId);
  if (!isClaudeCommand(command)) {
    throw new Error(`ペイン ${paneId} で claude が動いていないため終了しませんでした（${command || '取得できず'}）`);
  }

  const livePids = await readPids();
  if (livePids === null) {
    throw new Error('プロセスの生存確認ができないため終了しませんでした');
  }
  const meta = (await findSessions([paneId], { livePids })).get(paneId);
  const matched = meta && (claudeSessionId ? meta.sessionId === claudeSessionId : meta.pid === expectedPid);
  if (!matched) {
    throw new Error(`ペイン ${paneId} で動いているのは別のセッションのため終了しませんでした`);
  }

  await execAsync(`tmux kill-pane -t ${paneId}`);
  return meta;
}

export function resolveTmuxJsonlTarget({ claudeSessionId, cwd }) {
  if (!claudeSessionId) return null;
  return {
    sessionId: claudeSessionId,
    projectDir: cwdToProjectDir(cwd || ''),
  };
}

// tmux ペインをラップするセッションクラス
export class TmuxSession {
  constructor({ id, name, cwd, paneId, target, claudePid, status, waitingFor, userNamed }) {
    validatePaneId(paneId);
    this.id = id;
    this.name = name;
    // 人が付けた名前か（タブ名の定期更新で上書きしない。server/tab-title.js）
    this.userNamed = Boolean(userNamed);
    this.cwd = cwd;
    this.paneId = paneId;
    this.target = target;
    this.claudePid = claudePid ?? null;
    this.status = status ?? null;
    this.waitingFor = waitingFor ?? null;
    this.createdAt = new Date().toISOString();
    this.type = 'tmux';
    // /btw のオーバーレイを閉じる Escape の連打よけ（write と sendBtwKeys で共有）
    this.btwEscapeGuard = createBtwEscapeGuard({ cooldownMs: BTW_ESCAPE_COOLDOWN_MS });
  }

  write(text) {
    // INSERT への切り替えと本文の送信が、続けて来た別の write と入れ違わないよう直列にする。
    // 選択肢プロンプト待ちの間は入力欄が出ていないので vim の判定はしない
    // /btw のオーバーレイが開いていれば先に閉じる（prepareInputInPane）
    const waitingFor = this.waitingFor ?? null;
    this.writeChain = (this.writeChain || Promise.resolve())
      .then(() =>
        prepareInputInPane(this.paneId, {
          waitingFor,
          onDrift: (drift, screen) => tmuxDriftHandler?.(this, drift, screen),
          escapeGuard: this.btwEscapeGuard,
        }),
      )
      .then((state) => (state === 'stuck' ? null : sendKeysToPane(this.paneId, text)));
    return this.writeChain;
  }

  // /btw のオーバーレイの操作（閉じる・スクロール）。write と同じ鎖に載せ、画面の判定と送信を
  // 鎖の中で行う（入力前の Escape や連打と入れ違って、入力欄に戻った claude へ Escape が届かないように）。
  // 戻り値: { open: 送る直前にオーバーレイが開いていたか, sent: 送ったか }
  sendBtwKeys(keys) {
    const run = async () => {
      const list = assertValidChoiceKeys(keys);
      const screen = await capturePane(this.paneId);
      if (!parseBtwOverlay(screen)) return { open: false, sent: false };
      const toSend = list.filter((k) => k !== 'Escape' || this.btwEscapeGuard.tryEscape());
      if (toSend.length === 0) return { open: true, sent: false };
      await sendChoiceKeysToPane(this.paneId, toSend);
      return { open: true, sent: true };
    };
    const result = (this.writeChain || Promise.resolve()).then(run);
    // 失敗しても鎖を reject のまま残さない（以後の write が届かなくなるため）
    this.writeChain = result.catch(() => {});
    return result;
  }

  // 選択肢プロンプトの現在の状態を読むための画面テキスト
  getScreenText() {
    return capturePane(this.paneId);
  }

  sendChoiceKeys(keys) {
    return sendChoiceKeysToPane(this.paneId, keys);
  }

  sendChoiceText(text) {
    return sendChoiceTextToPane(this.paneId, text);
  }

  resize() {
    // tmux ペインのリサイズはユーザーのターミナルに任せる
  }

  kill() {
    // tmux ペインは kill しない（ユーザーのセッション）。
    // 明示的に終了するときは killClaudePane()（terminate_tmux_session）を使う
  }

  async getOutputBuffer() {
    // tmux capture-pane で現在の画面内容を取得
    try {
      const { stdout } = await execAsync(`tmux capture-pane -t ${this.paneId} -p -S -500`);
      return stdout;
    } catch {
      return '';
    }
  }

  onOutput() {
    // tmux ペインの出力はキャプチャしない（JSONL watcher に任せる）
  }

  onExit() {
    // tmux ペインの終了は監視しない
  }

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      paneId: this.paneId,
      target: this.target,
      claudePid: this.claudePid,
      status: this.status,
      waitingFor: this.waitingFor,
      createdAt: this.createdAt,
      ...(this.userNamed ? { userNamed: true } : {}),
      alive: true,
      type: 'tmux',
    };
  }
}

export class TmuxSessionManager {
  constructor() {
    this.sessions = new Map();
  }

  // id は再起動後の復元（open-tabs.js）で前回のブリッジ ID を引き継ぐときだけ渡す
  attachPane({ id: requestedId, paneId, name, cwd, target, claudePid, status, waitingFor, userNamed }) {
    const id = requestedId && !this.sessions.has(requestedId) ? requestedId : randomUUID().slice(0, 8);
    const session = new TmuxSession({
      id,
      name,
      cwd,
      paneId,
      target,
      claudePid,
      status,
      waitingFor,
      userNamed,
    });
    this.sessions.set(id, session);
    return session;
  }

  getSession(id) {
    return this.sessions.get(id) || null;
  }

  detachSession(id) {
    this.sessions.delete(id);
  }

  listSessions() {
    return Array.from(this.sessions.values()).map((s) => s.toJSON());
  }

  // アタッチ中のセッションの実体（画面読み取り等に使う）
  activeSessions() {
    return Array.from(this.sessions.values());
  }

  // 各 tmux セッションの status / waitingFor を最新化。変化があれば true を返す
  // resolvePids / readStatus はテストから差し替えられるようにしている。
  async refreshStatuses({ resolvePids = mapPaneIdsToPids, readStatus = readStatusByPid } = {}) {
    let changed = false;

    // resume_in_tmux 直後は claudePid が分からないので、ステータスファイルの
    // tmux フィールド（paneId）から逆引きしてバックフィルする
    // （これをしないと該当タブでは選択肢プロンプトが永久に検知されない）
    const unresolved = Array.from(this.sessions.values()).filter((s) => s.claudePid == null);
    if (unresolved.length > 0) {
      const pidByPane = await resolvePids(unresolved.map((s) => s.paneId));
      for (const s of unresolved) {
        const pid = pidByPane.get(s.paneId);
        if (pid != null) {
          s.claudePid = pid;
          changed = true;
        }
      }
    }

    for (const s of this.sessions.values()) {
      if (s.claudePid == null) continue;
      const { status, waitingFor, version, sessionId, name } = await readStatus(s.claudePid);
      // 今そのプロセスが書いている会話の ID（/branch・/clear で変わる）。読めなかった回は前の値を保つ
      if (sessionId) s.statusSessionId = sessionId;
      // Claude 側の生の名前（`-n` / `/rename`）。子セッションの親の解決に使う（child-session.js）
      if (name && name !== s.claudeName) {
        s.claudeName = name;
        changed = true;
      }
      // 形式のずれの判定用に、ステータスファイルの生の値を持つ（status はブリッジが 'starting' 等を入れる）
      s.rawStatus = { status, waitingFor };
      // バージョンは表示に使わないので changed には数えない（形式のずれの記録用）
      if (version) s.claudeVersion = version;
      if (status !== s.status || waitingFor !== s.waitingFor) {
        s.status = status;
        s.waitingFor = waitingFor;
        changed = true;
      }
    }
    return changed;
  }
}
