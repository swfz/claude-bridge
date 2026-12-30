import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { existsSync, lstatSync, readdirSync } from 'fs';
import { rm } from 'fs/promises';
import { randomUUID } from 'crypto';
import { basename, extname, join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { SessionManager, ReadonlySessionManager } from './session.js';
import { resolveResumeCwd, isValidProjectDir } from './resume-cwd.js';
import { Storage, DATA_DIR } from './storage.js';
import { isAllowedHost, isCrossOrigin } from './origin.js';
import { openScanStore } from './scan-store.js';
import { createSearchIndex } from './search-index.js';
import {
  findClaudeSessions,
  listClaudeSessions,
  listRecentDirs,
  listRecentSessions,
  loadSessionHistory,
} from './claude-sessions.js';
import { CodexWatcher, findCodexSession, listRecentCodexSessions, loadCodexHistory } from './codex-sessions.js';
import { JsonlWatcher, nextWatchedSessionId } from './jsonl-watcher.js';
import { createForkParentCache, createForkParentOpener } from './fork-parent.js';
import { resolveChildParents, seedJsonlClaudeName } from './child-name.js';
import { createChildSessionSpawner } from './child-session.js';
import { createPendingResumer } from './pane-restore.js';
import { applyReadonlyReplacements, createReplacementLog, planReadonlyReplacements } from './tab-replace.js';
import { CLAUDE_PROJECTS_DIR, cwdToProjectDir } from './jsonl-utils.js';
import { nextTabName } from './tab-title.js';
import { readSessionSummary, readSessionTitle } from './session-summary.js';
import { readSessionTurns } from './session-turns.js';
import { readSessionInsight } from './session-insight.js';
import {
  buildNewSessionArgs,
  isGitRepo,
  normalizePrompt,
  ptyArgs,
  tmuxCommand,
  waitForSessionCwd,
  waitForSessionCwdById,
  writePromptFile,
} from './new-session.js';
import { readRecentExchanges } from './session-recent.js';
import {
  isTmuxServerRunning,
  killClaudePane,
  listClaudeTmuxPanes,
  resolveTmuxJsonlTarget,
  resumeInTmuxWindow,
  setTmuxDriftHandler,
  launchInTmuxWindow,
  splitPaneAndLaunch,
  resumeInSplitPane,
  TmuxSessionManager,
} from './tmux-session.js';
import { enrichPanesWithSessionMeta, readStatusByPid } from './claude-session-meta.js';
import { listRunningSessions } from './running-sessions.js';
import { createSessionOpener } from './open-session.js';
import {
  loadOpenTabs,
  planRestore,
  removePaneSnapshot,
  saveOpenTabs,
  splitPending,
  tabsFromSessions,
  mergeUnrestoredTabs,
  updatePaneSnapshot,
  upsertPaneSnapshot,
} from './open-tabs.js';
import { parseChoicePrompt } from './choice-prompt.js';
import { parseBtwOverlay, isBtwCommand, createBtwWatch, createBtwCloseFilter } from './btw-overlay.js';
import {
  checkChoiceKeyEffect,
  checkChoicePrompt,
  checkStatusValues,
  createDriftReporter,
  createMismatchTracker,
  isSingleSelectAnswer,
  statusValuesForDrift,
} from './format-drift.js';
import { listSubagentTasks, readSubagentTranscript } from './subagent-tasks.js';
import { listShellTasks, readShellTaskOutput } from './shell-tasks.js';
import { readRateLimits } from './rate-limits.js';
import { listSlashCommands } from './slash-commands.js';
import { readSessionDiff } from './session-diff.js';
import { listDiffSources, readCommitDiff, readTurnDiff } from './session-diff-sources.js';
import { readSessionEditedFiles } from './session-completion.js';
import {
  getActivityCalendar,
  getActivityHeatmap,
  listActiveSessionIds,
  warmActivityCache,
} from './activity-heatmap.js';
import { getAnalytics } from './analytics.js';
import { isSensitivePath } from './sensitive-paths.js';
import {
  AttachmentError,
  MAX_ATTACHMENT_BYTES,
  checkUploadRequest,
  resolveAttachmentCwd,
  saveAttachment,
} from './attachments.js';

const PORT = process.env.PORT || 3000;
// 認証が無いので、既定では自分の PC からだけつながるようにする
const HOST = process.env.CLAUDE_BRIDGE_HOST || '127.0.0.1';
const app = express();
app.use((req, res, next) => {
  if (isAllowedHost(req.headers.host, HOST)) return next();
  res.status(403).send('host not allowed');
});
const server = createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  verifyClient: ({ req }) => isAllowedHost(req.headers.host, HOST) && !isCrossOrigin(req.headers),
});

// ローカルファイルプレビュー用エンドポイント
// /preview?path=/home/user/file.html
const MIME_MAP = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.sql': 'text/plain; charset=utf-8',
  '.sqlx': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  // .mov は ISO BMFF なので mp4 として配る（Firefox は Content-Type を厳密に見るため video/quicktime だと再生を拒む）
  '.mov': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
};

// プレビューを許すファイルサイズの上限。動画だけ緩めるのは、<video> が Range で
// 必要な範囲だけ取りに来る（res.sendFile が Range に応じる）＝丸ごと読み込まないため。
const MAX_PREVIEW_SIZE = 100 * 1024 * 1024;
const MAX_VIDEO_PREVIEW_SIZE = 2 * 1024 * 1024 * 1024;
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);

function maxPreviewSizeFor(ext) {
  return VIDEO_EXTS.has(ext) ? MAX_VIDEO_PREVIEW_SIZE : MAX_PREVIEW_SIZE;
}

// パスのサンドボックスチェック（home/tmp 配下のみ許可）
function validateSafePath(filePath) {
  if (!filePath) return { status: 400, error: 'path parameter required' };

  // セキュリティ: パス正規化でトラバーサル攻撃を防止
  const canonical = resolve(filePath);
  const home = resolve(process.env.HOME || '/home');
  const tmp = resolve('/tmp');
  if (
    !canonical.startsWith(home + '/') &&
    canonical !== home &&
    !canonical.startsWith(tmp + '/') &&
    canonical !== tmp
  ) {
    return { status: 403, error: 'Access denied: path must be under home or /tmp' };
  }
  return { status: 200, canonical };
}

// ファイルパスのセキュリティ検証と lstat 取得を共通化
function validatePreviewPath(filePath) {
  const safe = validateSafePath(filePath);
  if (safe.error) return safe;
  // /preview は dotfiles を許可して配信するので、資格情報の置き場（~/.ssh、.env 等）は
  // ここで明示的に拒否する（判定は server/sensitive-paths.js）
  if (isSensitivePath(safe.canonical)) {
    return { status: 403, error: 'Access denied: sensitive file' };
  }

  try {
    // シンボリックリンクを辿らず検査（リンク先への脱出を防止）
    const lstat = lstatSync(safe.canonical);
    if (lstat.isSymbolicLink()) {
      return { status: 403, error: 'Access denied: symlinks not allowed' };
    }
    if (!lstat.isFile()) {
      return { status: 400, error: 'Not a file' };
    }
    // サイズ上限（既定 100MB・動画は 2GB）
    if (lstat.size > maxPreviewSizeFor(extname(safe.canonical).toLowerCase())) {
      return { status: 413, error: 'File too large' };
    }
    return { status: 200, canonical: safe.canonical, lstat };
  } catch {
    return { status: 404, error: 'File not found' };
  }
}

// ファイラで常に除外するディレクトリ名
const EXCLUDED_DIRS = new Set(['node_modules']);

app.get('/preview', (req, res) => {
  const result = validatePreviewPath(req.query.path);
  if (result.error) {
    return res.status(result.status).send(result.error);
  }

  const ext = extname(result.canonical).toLowerCase();
  const mime = MIME_MAP[ext] || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  // dotfiles は既定 'ignore'（ドット始まりのセグメントを含むパスを 404 にする）なので明示的に許可する。
  // git worktree（.claude/worktrees/ 配下）のファイルがこれで開けなかった。
  // 到達できる範囲は validatePreviewPath()（home / /tmp 配下・非シンボリックリンク・
  // 機微なパスの拒否）で絞ってある
  res.sendFile(result.canonical, { dotfiles: 'allow' });
});

// ファイル存在確認 (プレビューボタンを出すべきかの判定用)
// プレビュー可能条件 (homeもしくは/tmp配下の実ファイル, サイズ上限内, 非シンボリックリンク) を満たす場合のみ ok
app.get('/file-exists', (req, res) => {
  const result = validatePreviewPath(req.query.path);
  res.setHeader('Cache-Control', 'no-cache');
  res.json({ exists: result.status === 200 });
});

// ファイラ用ディレクトリ一覧
// /ls?path=/home/user/project
// 隠しファイル・node_modules 等は除外する
app.get('/ls', (req, res) => {
  const safe = validateSafePath(req.query.path);
  if (safe.error) {
    return res.status(safe.status).send(safe.error);
  }

  try {
    const lstat = lstatSync(safe.canonical);
    if (lstat.isSymbolicLink()) {
      return res.status(403).send('Access denied: symlinks not allowed');
    }
    if (!lstat.isDirectory()) {
      return res.status(400).send('Not a directory');
    }
  } catch {
    return res.status(404).send('Directory not found');
  }

  let dirents;
  try {
    dirents = readdirSync(safe.canonical, { withFileTypes: true });
  } catch (err) {
    return res.status(500).send(`Failed to read directory: ${err.code || err.message}`);
  }

  const entries = dirents
    // 隠しファイル・除外ディレクトリは表示しない
    .filter((e) => !e.name.startsWith('.') && !EXCLUDED_DIRS.has(e.name))
    // シンボリックリンク・特殊ファイルは除外（プレビュー方針と揃える）
    .filter((e) => e.isDirectory() || e.isFile())
    .map((e) => ({
      name: e.name,
      type: e.isDirectory() ? 'dir' : 'file',
    }))
    // ディレクトリを先頭にしてアルファベット順
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  res.setHeader('Cache-Control', 'no-cache');
  res.json({ path: safe.canonical, entries });
});

// ファイラのルート候補
// サンドボックス（home / /tmp 配下）の起点をクライアントに教えるだけ。
// クライアント側は絶対パスだけを扱えるようにしたいので `~` の展開はここで済ませる。
app.get('/roots', (req, res) => {
  const home = resolve(process.env.HOME || '/home');
  const homeTmp = join(home, 'tmp');
  res.setHeader('Cache-Control', 'no-cache');
  res.json({ home, tmp: '/tmp', homeTmp: existsSync(homeTmp) ? homeTmp : null });
});

// ファイラ用の再帰ファイル名検索
// /search?path=<dir>&q=<term>
// cwd 配下を walk し、ファイル名に q を含むものを返す。隠し/node_modules は除外、
// シンボリックリンクは辿らない。暴走防止に件数・訪問数の上限を設ける。
app.get('/search', (req, res) => {
  const safe = validateSafePath(req.query.path);
  if (safe.error) {
    return res.status(safe.status).send(safe.error);
  }
  const q = String(req.query.q || '')
    .trim()
    .toLowerCase();
  if (!q) {
    return res.json({ matches: [], truncated: false });
  }

  try {
    const st = lstatSync(safe.canonical);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return res.status(400).send('Not a directory');
    }
  } catch {
    return res.status(404).send('Directory not found');
  }

  const MAX_MATCHES = 300;
  const MAX_VISIT = 20000;
  const matches = [];
  let visited = 0;
  const stack = [safe.canonical];

  while (stack.length > 0 && matches.length < MAX_MATCHES && visited < MAX_VISIT) {
    const dir = stack.pop();
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of dirents) {
      if (matches.length >= MAX_MATCHES || visited >= MAX_VISIT) break;
      if (e.name.startsWith('.') || EXCLUDED_DIRS.has(e.name)) continue;
      if (e.isSymbolicLink()) continue; // リンクは辿らない
      visited++;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name.toLowerCase().includes(q)) {
        matches.push({ name: e.name, path: full });
      }
    }
  }

  matches.sort((a, b) => a.name.localeCompare(b.name));
  res.setHeader('Cache-Control', 'no-cache');
  res.json({ matches, truncated: matches.length >= MAX_MATCHES });
});

// 入力欄からの添付（画像・バイナリ）。保存したパスをクライアントが本文に足して既存の送信経路に流す。
// 判定・保存は server/attachments.js。ヘッダの検証は express.raw より前に行う
// （Content-Type が違うと raw は本文を読まずに素通しするため）
app.post(
  '/attachments',
  (req, res, next) => {
    const bad = checkUploadRequest(req.headers);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    next();
  },
  express.raw({ type: 'application/octet-stream', limit: MAX_ATTACHMENT_BYTES }),
  async (req, res) => {
    try {
      const session = findSession(typeof req.query.sessionId === 'string' ? req.query.sessionId : '');
      if (!session) return res.status(404).json({ error: 'session not found' });
      // cwd はクライアントから受け取らない（ステータスファイル → JSONL → セッションの順に解決）
      const target = resolveClaudeTarget(session);
      const cwd = await resolveAttachmentCwd({
        claudePid: session.claudePid,
        jsonlPath: target ? join(CLAUDE_PROJECTS_DIR, target.projectDir, `${target.claudeSessionId}.jsonl`) : null,
        sessionCwd: session.cwd,
        readSummaryCwd: async (p) => (await readSessionSummary(p)).cwd,
      });
      const name = typeof req.query.name === 'string' ? req.query.name : '';
      // 0 バイトのファイルは express.raw が body を作らない（Content-Type は上で確かめ済み）
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      res.json(await saveAttachment({ cwd, name, data }));
    } catch (e) {
      if (e instanceof AttachmentError) return res.status(e.status).json({ error: e.message });
      console.error('attachment upload failed:', e.message);
      res.status(500).json({ error: 'upload failed' });
    }
  },
  // express.raw の上限超過（413）などを JSON で返す
  // eslint-disable-next-line no-unused-vars
  (err, req, res, next) => {
    res
      .status(err.status || err.statusCode || 400)
      .json({ error: err.type === 'entity.too.large' ? 'file too large' : err.message });
  },
);

// クライアントのビルド成果物を配信
const __dirname = dirname(fileURLToPath(import.meta.url));
const clientDist = join(__dirname, '..', 'client', 'dist');
// HTML はキャッシュ禁止、JS/CSS はハッシュ付きなので長期キャッシュOK
app.use(
  express.static(clientDist, {
    setHeaders: (res, path) => {
      if (path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    },
  }),
);
// SPA フォールバック
app.get('/{*splat}', (req, res) => {
  const indexPath = join(clientDist, 'index.html');
  if (existsSync(indexPath)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(indexPath);
  } else {
    res.status(404).send('Client not built. Run: cd client && npm run build');
  }
});

const storage = new Storage();
const sessionManager = new SessionManager(storage);
const tmuxSessionManager = new TmuxSessionManager();
const readonlySessionManager = new ReadonlySessionManager();
const jsonlWatcher = new JsonlWatcher();
const codexWatcher = new CodexWatcher();

// クライアントから来るセッション ID 配列（Star 付きなど）を検証する。
// ファイル名の一部になるので inbox と同じ文字種に限り、件数も抑える。
function sanitizeSessionIds(ids) {
  if (!Array.isArray(ids)) return [];
  return ids.filter((id) => typeof id === 'string' && /^[\w-]+$/.test(id)).slice(0, 200);
}

// ホーム画面の「直近のセッション」の期間。クライアント指定を 1〜365 日に丸める
function clampDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n)) return 7;
  return Math.min(365, Math.max(1, Math.floor(n)));
}

// 「直近のセッション」の件数上限。固定 50 件だと活発な期間は新しい数日分で埋まって
// 30 日を選んでも 7 日分しか見えなくなるため、期間に比例させる（1 日あたり 10 件・下限 50・上限 500）
function recentSessionLimit(days) {
  return Math.min(500, Math.max(50, days * 10));
}

// 活動グラフの棒・升目で選んだ期間（ローカル日付の from〜to）。
// 形式が違うものは絞り込みなし（従来どおり日数で）に倒す
function sanitizePeriod(period) {
  const from = period?.from;
  const to = period?.to;
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(from) || !isDate(to) || from > to) return null;
  return { from, to };
}

// ヒートマップの期間。1 年分の升目が既定で、指定は 28〜730 日に丸める
function clampHeatmapDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n)) return 365;
  return Math.min(730, Math.max(28, Math.floor(n)));
}

// 週間カレンダーの期間（ms）。数値で from < to、長さは 1 か月までに制限する
const CALENDAR_MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
function sanitizeCalendarRange(fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  if (fromMs >= toMs || toMs - fromMs > CALENDAR_MAX_RANGE_MS) return null;
  return { fromMs, toMs };
}

function findSession(id) {
  return sessionManager.getSession(id) || tmuxSessionManager.getSession(id) || readonlySessionManager.getSession(id);
}

// `/branch` の分岐元（JSONL の先頭の forkedFrom）。サイドバーで分岐先を分岐元の直下に入れ子にするため
const forkParents = createForkParentCache();

// 監視中の JSONL の分岐元を非同期で読み、新しく分かったら session_list を配り直す
// （allSessions は同期なので、ここでは待たない）
function scheduleForkParentLookup(filePath) {
  forkParents
    .refresh(filePath)
    .then((changed) => {
      if (changed) broadcastSessionList();
    })
    .catch(() => {});
}

function allSessions() {
  const sessions = [
    ...sessionManager.listSessions(),
    ...tmuxSessionManager.listSessions(),
    ...readonlySessionManager.listSessions(),
  ];
  // watcher が把握している JSONL から claudeSessionId / projectDir を付与する。
  // ブラウザ再読込後にクライアントが履歴を再取得できるようにするため。
  // 分岐先なら分岐元の ID（forkedFromSessionId）も付ける
  const withParents = sessions.map((s) => {
    const meta = jsonlWatcher.getSessionMeta(s.id);
    const file = jsonlWatcher.getTargetFile(s.id);
    let forkedFromSessionId = null;
    if (file) {
      forkedFromSessionId = forkParents.peek(file);
      if (!forkedFromSessionId) scheduleForkParentLookup(file);
    }
    const withMeta = meta ? { ...s, ...meta } : s;
    return forkedFromSessionId && forkedFromSessionId !== withMeta.claudeSessionId
      ? { ...withMeta, forkedFromSessionId }
      : withMeta;
  });
  // 名前の規則（`<親8>/<子タイトル>`）で親を持つ子セッションに childOfSessionId を付ける（child-name.js）。
  // 名前は tmux / 内蔵 PTY ならステータスファイルの name（起動直後から読める）、無ければ JSONL の custom-title
  return resolveChildParents(withParents, (s) => {
    const live = findSession(s.id);
    return live?.claudeName || live?.jsonlClaudeName || null;
  });
}

// 同じ claudeSessionId の tmux タブが開いた閲覧タブを閉じる（tab-replace.js）。閉じたら true
const tabReplacements = createReplacementLog();
function replaceShadowedReadonlyTabs(sessions = allSessions()) {
  const plan = planReadonlyReplacements(sessions);
  if (plan.length === 0) return false;
  applyReadonlyReplacements(plan, {
    stopWatching: (id) => jsonlWatcher.stopWatching(id),
    removeReadonly: (id) => readonlySessionManager.remove(id),
    getTmuxTab: (id) => tmuxSessionManager.getSession(id),
    log: (message) => console.log(message),
  });
  tabReplacements.record(plan);
  return true;
}

function sessionListPayload(sessions = allSessions()) {
  return { type: 'session_list', sessions, replacedTabs: tabReplacements.list(sessions) };
}

function broadcastSessionList() {
  let sessions = allSessions();
  if (replaceShadowedReadonlyTabs(sessions)) sessions = allSessions();
  persistOpenTabs(sessions);
  broadcast(sessionListPayload(sessions));
}

// ---- 開いていたものの保存と再起動後の復元（server/open-tabs.js） ----

// このプロセスの起動 ID。クライアントは再接続時に変わっていたら手元の会話を捨てて取り直す
// （停止中に進んだ分は watcher の attachExisting では流れてこないため）
const BOOT_ID = randomUUID();
// 復元が終わるまでは保存しない（途中の状態で前回の内容を上書きしないため）
let openTabsReady = false;
let lastOpenTabsJson = null;
// tmux 上で動いている claude のスナップショット（ブリッジのタブにしていないものも含む）
let paneSnapshot = [];
// 起動時に動いていなかったもの（ホームの「まとめて tmux で再開」の対象）
let pendingTabs = [];
let resumingPending = false;
// 一括再開が起こしている最中・順番待ちの claudeSessionId（別の経路で 2 本目を立てないため）
let resumingPendingIds = new Set();
// 起動時の復元に失敗したときの前回のタブ。保存時に足し、次の起動で復元できるよう残す
let unrestoredTabs = [];

function persistOpenTabs(sessions = allSessions()) {
  if (!openTabsReady) return;
  const state = {
    tabs: mergeUnrestoredTabs(tabsFromSessions(sessions), unrestoredTabs),
    panes: paneSnapshot,
    pending: pendingTabs,
  };
  const json = JSON.stringify(state);
  if (json === lastOpenTabsJson) return;
  try {
    saveOpenTabs(state);
    lastOpenTabsJson = json;
  } catch (e) {
    console.error('open-tabs: save failed:', e.message);
  }
}

function restorableTabsPayload() {
  return {
    type: 'restorable_tabs',
    resuming: resumingPending,
    tabs: pendingTabs.map((t) => ({
      claudeSessionId: t.claudeSessionId,
      name: t.tab?.name || t.name || null,
      cwd: t.cwd,
      tmuxSession: t.tmuxSession,
      windowName: t.windowName,
      wasTab: Boolean(t.tab),
    })),
  };
}

function broadcastRestorableTabs() {
  persistOpenTabs();
  broadcast(restorableTabsPayload());
}

// 一括再開以外の経路（ホームの「tmux で再開」「tmux ペインに接続」「再開（内蔵）」）で
// claude を動かしたセッションを再開待ちから外す。残しておくと一括再開で同じセッションのタブが重複する。
// 閲覧タブを開いただけでは claude は動かないので外さない（重複は resumePendingTabs の hasTab で防ぐ）
function dropPending(claudeSessionId) {
  if (!claudeSessionId || !pendingTabs.some((t) => t.claudeSessionId === claudeSessionId)) return;
  pendingTabs = pendingTabs.filter((t) => t.claudeSessionId !== claudeSessionId);
  broadcastRestorableTabs();
}

// tmux が応答しないと exec が返らず、listen 前の復元で起動が止まるので上限を設ける
const LIVE_CLAUDE_TIMEOUT_MS = 10_000;

// 生きている claude の tmux ペイン（claudeSessionId 付き）と起動中セッション
async function readLiveClaude() {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('tmux / セッション一覧の読み取りがタイムアウトしました')),
      LIVE_CLAUDE_TIMEOUT_MS,
    );
  });
  try {
    const [panes, running, tmuxAlive] = await Promise.race([
      Promise.all([
        listClaudeTmuxPanes().then(enrichPanesWithSessionMeta),
        listRunningSessions({ metaOnly: true }),
        isTmuxServerRunning(),
      ]),
      timeout,
    ]);
    return { panes, running, tmuxAlive };
  } finally {
    clearTimeout(timer);
  }
}

// tmux 上の claude を定期的に記録する。PC/WSL の終了処理中は tmux が応答しなくなるので
// その間は前回の内容を保つ（updatePaneSnapshot の tmuxAlive）
const PANE_SNAPSHOT_INTERVAL = 30_000;
async function refreshPaneSnapshot() {
  if (!openTabsReady) return;
  try {
    const [panes, tmuxAlive] = await Promise.all([
      listClaudeTmuxPanes().then(enrichPanesWithSessionMeta),
      isTmuxServerRunning(),
    ]);
    paneSnapshot = updatePaneSnapshot(paneSnapshot, panes, { tmuxAlive });
    persistOpenTabs();
  } catch (e) {
    console.error('open-tabs: snapshot failed:', e.message);
  }
}
const paneSnapshotInterval = setInterval(refreshPaneSnapshot, PANE_SNAPSHOT_INTERVAL);
wss.on('close', () => clearInterval(paneSnapshotInterval));

// resume 時に cwd を元リポジトリへ差し替えたことを知らせる文言（home_notice）
function relocatedNotice({ originalCwd, cwd }) {
  return `worktree ${originalCwd} が見つからないため、元のリポジトリ ${cwd} で再開しました`;
}

// 閉じた WebSocket への送信は 'error' を emit してプロセスを落とし得るので、
// 非同期処理の完了後に返すものはこれを通す（リロードで ws が消えていても続行する）。
function sendTo(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(payload));
}

// tmux ペインをブリッジのタブとして開く。attach_tmux_pane（既存ペインへの接続）と
// resume_in_tmux（新しい window で resume 起動）の共通処理。
function attachTmuxPaneAsSession(
  ws,
  { paneId, name, cwd, target, claudePid, claudeSessionId, status, waitingFor, userNamed },
) {
  dropPending(claudeSessionId);
  const { session, resolved } = openTmuxTab({
    paneId,
    name,
    userNamed,
    cwd,
    target,
    claudePid,
    claudeSessionId,
    status,
    waitingFor,
  });
  if (resolved) {
    loadSessionHistory(resolved.sessionId, resolved.projectDir).then((history) => {
      sendTo(ws, {
        type: 'session_history',
        bridgeSessionId: session.id,
        messages: history,
      });
    });
  }
  sendTo(ws, { type: 'session_opened', bridgeSessionId: session.id });
  broadcastSessionList();
  return session;
}

// 新規セッションを tmux の新しい window で起動する（new_session の launch: 'tmux'）。
// resume_in_tmux と同じく window ができた時点でタブを開いて「起動中」を見せる。
// sessionId は --session-id で先に決めるので、JSONL の監視先は起動前から分かる。
// -w のときだけ claude が worktree へ移るので、ステータスファイルに移り先が出たら監視を張り直す
async function startNewSessionInTmux(ws, { name, userNamed, cwd, worktree, worktreeName, model, prompt }) {
  const claudeSessionId = randomUUID();
  let tab = null;
  let promptFile = null;
  try {
    const args = buildNewSessionArgs({ worktree, worktreeName, model, sessionId: claudeSessionId });
    promptFile = prompt ? await writePromptFile(DATA_DIR, claudeSessionId, prompt) : null;
    await launchInTmuxWindow({
      command: tmuxCommand(args, promptFile),
      cwd,
      windowName: name,
      onWindowCreated: (pane) => {
        tab = attachTmuxPaneAsSession(ws, {
          paneId: pane.paneId,
          name: name || pane.windowName,
          userNamed,
          cwd,
          target: pane.target,
          claudePid: null,
          claudeSessionId,
          status: 'starting',
        });
      },
    });
  } catch (e) {
    console.error('new_session (tmux) failed:', e.message);
    // 起動できていればシェルが読んだ直後に消しているが、失敗したときは残るので消す
    if (promptFile) rm(promptFile, { force: true }).catch(() => {});
    const message = `tmux で起動できませんでした: ${e.message}`;
    if (tab) {
      if (tab.claudePid == null) {
        tab.status = 'failed';
        broadcastSessionList();
      }
      sendTo(ws, { type: 'error', message });
    } else {
      sendTo(ws, { type: 'new_session_error', message });
    }
    return;
  }
  if (!worktree || !tab) return;
  const worktreeCwd = await waitForSessionCwdById(claudeSessionId);
  if (!worktreeCwd || tmuxSessionManager.getSession(tab.id) !== tab) return;
  tab.cwd = worktreeCwd;
  rewatchFromStart(tab, worktreeCwd, claudeSessionId);
  broadcastSessionList();
}

// -w の claude が worktree へ移った後、JSONL の監視をその cwd から作った置き場に張り直す。
// 既に書かれた行も配る（fromStart）。新規作成（tmux）と子セッション（Fork）で共用する
function rewatchFromStart(tab, cwd, claudeSessionId) {
  jsonlWatcher.stopWatching(tab.id);
  jsonlWatcher.startWatching({
    bridgeSessionId: tab.id,
    cwd,
    sessionId: claudeSessionId,
    fromStart: true,
    onMessage: (chatMsg) => broadcast(chatMsg),
  });
}

// サイドバーの Fork: 親の tmux ペインを割って、名前の規則で親を示す新規セッションを起こす（child-session.js）。
// 子のタブは session_opened を送らない（アクティブタブを奪わず、親に留まったまま続けて作れるように）
const childSpawner = createChildSessionSpawner({
  getParent: (tabId) => {
    const tab = tmuxSessionManager.getSession(tabId);
    if (!tab) return null;
    const meta = jsonlWatcher.getSessionMeta(tab.id);
    return {
      paneId: tab.paneId,
      cwd: tab.cwd,
      claudeSessionId: meta?.claudeSessionId || null,
      projectDir: meta?.projectDir,
    };
  },
  resolveCwd: (args) => resolveResumeCwd(args),
  isGitRepo: (cwd) => isGitRepo(cwd),
  splitPane: (args) => splitPaneAndLaunch(args),
  openTab: ({ paneId, target, cwd, title, rawName, claudeSessionId }) => {
    const { session } = openTmuxTab({
      paneId,
      // 子タイトルは人が付けた名前なので、ai-title で上書きしない
      name: title,
      userNamed: true,
      cwd,
      target,
      claudePid: null,
      claudeSessionId,
      status: 'starting',
    });
    // pid が分かってステータスファイルの name が読めるまでの間も入れ子にする
    session.claudeName = rawName;
    return session;
  },
  waitForCwd: (sessionId, worktreeName) => waitForSessionCwdById(sessionId, { worktreeName }),
  rewatch: (tab, cwd, sessionId) => rewatchFromStart(tab, cwd, sessionId),
  isCurrent: (tab) => tmuxSessionManager.getSession(tab.id) === tab,
  onChange: () => broadcastSessionList(),
  log: (message) => console.error(message),
});

// tmux タブを作って JSONL 監視を始めるところまで（ws には何も送らない）。
// 起動時の復元と一括再開はこれだけを使う（session_opened でアクティブタブを奪わないため）
// projectDir は JSONL の置き場が cwd から作ったものとずれる（worktree）ときの上書き（分岐元の自動再開が渡す）
function openTmuxTab({
  id,
  paneId,
  name,
  userNamed,
  cwd,
  target,
  claudePid,
  claudeSessionId,
  status,
  waitingFor,
  projectDir,
}) {
  const session = tmuxSessionManager.attachPane({
    id,
    paneId,
    name: name || `tmux: ${target}`,
    userNamed,
    cwd,
    target,
    claudePid,
    status,
    waitingFor,
  });

  // ペインごとに解決済みの sessionId がある場合だけ JSONL に紐づける。
  // cwd の最新 JSONL 推定は、複数 tmux セッション/同一 cwd で取り違えるため使わない。
  const overrideDir = isValidProjectDir(projectDir) ? projectDir : undefined;
  const base = resolveTmuxJsonlTarget({ claudeSessionId, cwd });
  const resolved = base && overrideDir ? { ...base, projectDir: overrideDir } : base;
  if (resolved) {
    // JSONL 監視開始（新規メッセージのみ配信）
    jsonlWatcher.startWatching({
      bridgeSessionId: session.id,
      cwd,
      sessionId: resolved.sessionId,
      attachExisting: true,
      projectDir: overrideDir,
      onMessage: (chatMsg) => broadcast(chatMsg),
    });
  }
  seedClaudeName(session);
  return { session, resolved };
}

// 開いた直後のタブに JSONL の custom-title（子セッションの規則の名前）を一度だけ読んで入れる。
// 入ったら session_list を配り直す（復元した子が定期更新を待たずに親の直下に入るように）
function seedClaudeName(session) {
  const meta = jsonlWatcher.getSessionMeta(session.id);
  if (!meta?.projectDir || !meta.claudeSessionId) return;
  seedJsonlClaudeName(
    session,
    join(CLAUDE_PROJECTS_DIR, meta.projectDir, `${meta.claudeSessionId}.jsonl`),
    readSessionTitle,
  )
    .then((changed) => {
      if (changed && findSession(session.id) === session) broadcastSessionList();
    })
    .catch(() => {});
}

// 閲覧タブを作って JSONL 監視を始めるところまで（open_readonly_session と復元で共用）
function openReadonlyTab({ id, name, userNamed, cwd, claudeSessionId, projectDir, agent }) {
  const session = readonlySessionManager.create({
    id,
    name: name || `閲覧: ${(claudeSessionId || '').slice(0, 8)}`,
    userNamed,
    cwd,
    claudeSessionId,
    projectDir: agent === 'codex' ? null : projectDir,
    agent,
  });
  if (session.agent === 'codex') {
    codexWatcher.start({ bridgeSessionId: session.id, threadId: claudeSessionId, onMessage: (m) => broadcast(m) });
    return session;
  }
  // 既存 JSONL の新着のみ監視（attachExisting）。プロセス起動はしない
  try {
    jsonlWatcher.startWatching({
      bridgeSessionId: session.id,
      cwd,
      resumeSessionId: claudeSessionId,
      attachExisting: true,
      // JSONL の置き場が cwd から作ったものとずれる（worktree）ときのため、分かっている置き場を優先する
      projectDir: isValidProjectDir(projectDir) ? projectDir : undefined,
      onMessage: (chatMsg) => broadcast(chatMsg),
    });
  } catch (e) {
    // 監視できない（cwd が無い等）タブを半端に残さない
    readonlySessionManager.remove(session.id);
    throw e;
  }
  seedClaudeName(session);
  return session;
}

// ブリッジのタブだったもの（tab）を生きているペインに繋ぎ直す。pid・target・status はペインの値を使う
function attachLivePane(tab, pane) {
  return openTmuxTab({
    id: tab.id,
    paneId: pane.paneId,
    name: tab.name || `tmux: ${pane.target}`,
    userNamed: tab.userNamed,
    cwd: pane.cwd || tab.cwd,
    target: pane.target,
    claudePid: pane.claudePid,
    claudeSessionId: tab.claudeSessionId,
    status: pane.status,
    waitingFor: pane.waitingFor,
  }).session;
}

// 起動時に前回のタブを開き直し、動いていないものを再開待ちにする。
// 1 件の失敗で起動を止めないよう、タブ単位で握る
async function restoreOpenTabs() {
  const saved = loadOpenTabs();
  try {
    const { panes, running, tmuxAlive } = await readLiveClaude();
    paneSnapshot = updatePaneSnapshot([], panes, { tmuxAlive: true });
    if (saved.tabs.length === 0 && saved.panes.length === 0 && saved.pending.length === 0) return;
    const plan = planRestore(saved, panes, running);
    // 保存順（＝タブの並び）を保つため、元の tabs の順に開く
    const attachBySid = new Map(plan.attach.map((a) => [a.tab.claudeSessionId, a]));
    const readonlyBySid = new Map(plan.readonly.map((t) => [t.claudeSessionId, t]));
    const ordered = [...saved.tabs, ...plan.attach.map((a) => a.tab), ...plan.readonly];
    const opened = new Set();
    for (const entry of ordered) {
      const sid = entry.claudeSessionId;
      const a = attachBySid.get(sid);
      const ro = readonlyBySid.get(sid);
      // 元が tmux のタブは attach か（tmux 外で動いていれば）readonly、元が閲覧なら readonly
      const kind = entry.type === 'readonly' ? 'readonly' : a ? 'tmux' : ro ? 'readonly' : null;
      if (!kind || opened.has(`${kind}:${sid}`)) continue;
      try {
        if (kind === 'tmux') attachLivePane(a.tab, a.pane);
        else openReadonlyTab(entry.type === 'readonly' ? entry : ro);
        opened.add(`${kind}:${sid}`);
      } catch (e) {
        console.error(`open-tabs: restore failed (${sid}):`, e.message);
      }
    }
    pendingTabs = plan.pending;
    console.log(
      `open-tabs: restored ${opened.size} tab(s)` +
        (pendingTabs.length ? `, ${pendingTabs.length} session(s) waiting to resume` : '') +
        (tmuxAlive ? '' : ' (tmux not running)'),
    );
  } catch (e) {
    // 突き合わせられなかったときは前回の内容を失わないよう、ファイルをそのまま残す
    console.error('open-tabs: restore failed:', e.message);
    paneSnapshot = saved.panes;
    pendingTabs = saved.pending;
    unrestoredTabs = saved.tabs;
  } finally {
    // 前回の閲覧タブと tmux タブが両方戻ったら閲覧タブを閉じる（再接続したクライアントは replacedTabs で移る）
    replaceShadowedReadonlyTabs();
    openTabsReady = true;
    persistOpenTabs();
  }
}

// 再開待ちを tmux で起こす本体（pane-restore.js）。落ちる前に同じ window にいたペインは同じ window に分割で戻す。
// 「元の window → 戻した後のペイン」の対応表をこのインスタンスが持つ（ブリッジの再起動で消える）
const pendingResumer = createPendingResumer({
  resolveCwd: async (entry) => {
    if (!entry.cwd) return { cwd: entry.cwd };
    const resolved = await resolveResumeCwd({
      cwd: entry.cwd,
      claudeSessionId: entry.claudeSessionId,
      projectDir: entry.projectDir,
    });
    return { cwd: resolved.cwd, notice: resolved.relocated ? relocatedNotice(resolved) : null };
  },
  resumeWindow: ({ entry, cwd, onWindowCreated }) =>
    resumeInTmuxWindow({
      claudeSessionId: entry.claudeSessionId,
      cwd,
      tmuxSession: entry.tmuxSession,
      windowName: entry.windowName,
      onWindowCreated,
    }),
  resumeSplit: ({ entry, cwd, parentPaneId, onPaneCreated }) =>
    resumeInSplitPane({ claudeSessionId: entry.claudeSessionId, parentPaneId, cwd, onPaneCreated }),
  // スナップショットに名前が無い（名前の保存より前の記録）ときは JSONL の custom-title を見る
  readRawName: async (entry) => {
    if (!entry.projectDir) return null;
    const titles = await readSessionTitle(
      join(CLAUDE_PROJECTS_DIR, entry.projectDir, `${entry.claudeSessionId}.jsonl`),
    );
    return titles?.rawCustomTitle || null;
  },
  openTab: (entry, pane, cwd) => {
    // tmux だけで開いていたものはタブにしない（window を作り直すだけ）
    if (!entry.tab) return null;
    const tab = openTmuxTab({
      id: entry.tab.id,
      paneId: pane.paneId,
      name: entry.tab.name || pane.windowName,
      userNamed: entry.tab.userNamed,
      cwd,
      target: pane.target,
      claudePid: null,
      claudeSessionId: entry.claudeSessionId,
      status: 'starting',
    }).session;
    broadcastSessionList();
    return tab;
  },
  onResumed: (entry, pane, cwd) => {
    pendingTabs = pendingTabs.filter((t) => t.claudeSessionId !== entry.claudeSessionId);
    paneSnapshot = upsertPaneSnapshot(paneSnapshot, {
      ...pane,
      claudeSessionId: entry.claudeSessionId,
      claudeName: entry.claudeName,
      cwd,
    });
    broadcastRestorableTabs();
  },
  onChange: () => broadcastSessionList(),
});

// 再開待ちを 1 件ずつ tmux で起こす（window 作成・起動確認で 1 件最大 20 秒かかるので直列）。
// 元の tmux セッション名・window 名で作り直し、同じ window にいたものは分割で戻す（pane-restore.js）。
// ブリッジのタブだったものはタブも同じ ID で開き直す
async function resumePendingTabs(ids) {
  if (resumingPending) return;
  resumingPending = true;
  broadcastRestorableTabs();
  const errors = [];
  const notices = [];
  const fallbacks = [];
  try {
    const want = new Set(ids);
    const targets = pendingTabs.filter((t) => want.size === 0 || want.has(t.claudeSessionId));
    resumingPendingIds = new Set(targets.map((t) => t.claudeSessionId));
    // 押すまでの間に手で resume 済みのものは起こさない（claude を 2 本立てない）
    const { panes, running } = await readLiveClaude();
    const split = splitPending(targets, panes, running);
    const done = new Set(split.skip.map((p) => p.claudeSessionId));
    // すでにブリッジのタブとして開いているもの（同じ種類）は開き直さない
    const hasTab = (type, sid) => allSessions().some((s) => s.type === type && s.claudeSessionId === sid);
    // 1 件の失敗で残りの再開を止めないよう、タブ単位で握る
    const openEach = (list, type, open) => {
      for (const item of list) {
        const sid = (item.tab ?? item).claudeSessionId;
        try {
          if (!hasTab(type, sid)) open(item);
          done.add(sid);
        } catch (e) {
          console.error(`resume pending: open ${type} tab failed (${sid}):`, e.message);
          errors.push(`${(item.tab ?? item).name || sid.slice(0, 8)}: ${e.message}`);
        }
      }
    };
    openEach(split.attach, 'tmux', ({ tab, pane }) => attachLivePane(tab, pane));
    openEach(split.readonly, 'readonly', (tab) => openReadonlyTab(tab));
    pendingTabs = pendingTabs.filter((t) => !done.has(t.claudeSessionId));
    broadcastSessionList();
    broadcastRestorableTabs();

    const result = await pendingResumer.resume(split.resume, { livePanes: panes });
    errors.push(...result.errors);
    notices.push(...result.notices);
    fallbacks.push(...result.fallbacks);
  } catch (e) {
    console.error('resume pending sessions failed:', e.message);
    errors.push(e.message);
  } finally {
    resumingPending = false;
    resumingPendingIds = new Set();
    broadcastRestorableTabs();
    if (notices.length) broadcast({ type: 'home_notice', message: notices.join(' / ') });
    const parts = [];
    if (errors.length) parts.push(`tmux で再開できなかったセッションがあります: ${errors.join(' / ')}`);
    if (fallbacks.length) {
      parts.push(`同じ window に分割で戻せず、新しい window で再開したセッションがあります: ${fallbacks.join(' / ')}`);
    }
    if (parts.length) broadcast({ type: 'home_error', message: parts.join(' / ') });
  }
}

// JSONL の読み先（<projectDir>/<claudeSessionId>）を解決する。readonly セッションは
// 自分で両方持ち、それ以外は watcher が監視中の JSONL から把握している。
function resolveClaudeTarget(session) {
  if (!session) return null;
  const meta =
    session.claudeSessionId && session.projectDir
      ? {
          claudeSessionId: session.claudeSessionId,
          projectDir: session.projectDir,
        }
      : jsonlWatcher.getSessionMeta(session.id);
  return meta?.claudeSessionId && meta?.projectDir ? meta : null;
}

// 差分ドロワーの範囲。知らない値は作業ツリー全体（従来どおり）
function normalizeDiffScopeParam(value) {
  return ['session', 'commit', 'turn'].includes(value) ? value : 'all';
}

// 差分の ref。commit はハッシュ（16 進 7〜40 桁）、turn は 1 以上の整数（数字の文字列も受ける）。それ以外・不正は null
function normalizeDiffRef(scope, value) {
  if (scope === 'commit') return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) ? value : null;
  if (scope === 'turn') {
    const n = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value;
    return Number.isInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

// 差分の読み先（JSONL と cwd）。どちらもクライアントからは受け取らずセッションから解決する
async function resolveDiffTarget(sessionId) {
  const session = findSession(sessionId);
  if (!session) throw new Error('セッションが見つかりません');
  const target = resolveClaudeTarget(session);
  const filePath = target ? join(CLAUDE_PROJECTS_DIR, target.projectDir, `${target.claudeSessionId}.jsonl`) : null;
  let cwd = session.cwd;
  if (!cwd && filePath) cwd = (await readSessionSummary(filePath)).cwd;
  return { filePath, cwd };
}

// ピン/レビューの保存キーを解決する。claudeSessionId を優先し、無ければ
// ブリッジ sessionId にフォールバック。ファイル名に使うため形式を検証して不正なら null。
function sessionKeyOf(msg) {
  const key = msg.sessionKey || msg.sessionId || '';
  return /^[\w-]+$/.test(key) ? key : null;
}

// ピンの対象（JSONL の uuid）。保存するだけだが、長さと文字種は絞っておく
const PIN_EXCERPT_MAX = 300;
function sanitizePinUuid(value) {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : null;
}

// ping/pong で接続切れを検知
const PING_INTERVAL = 30_000;
const pingInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, PING_INTERVAL);

wss.on('close', () => clearInterval(pingInterval));

// 選択肢プロンプト（AskUserQuestion / ツール許可 / trust 確認）の現在の状態を画面から読む。
// JSONL には回答後にしか書かれないので、待っている間の情報源は画面テキストだけ。
// 戻り値は { ok, screen, prompt }。ok: false は画面を読めなかった（tmux の失敗など）で、
// 「読んだがパースできなかった」（ok: true, prompt: null）と分ける（形式のずれの判定で取り違えないため）
async function readChoiceScreen(session) {
  if (!session || typeof session.getScreenText !== 'function') return { ok: false, screen: '', prompt: null };
  let screen;
  try {
    screen = await session.getScreenText();
  } catch (e) {
    console.error(`Failed to read screen of session ${session.id}:`, e.message);
    return { ok: false, screen: '', prompt: null };
  }
  try {
    return { ok: true, screen, prompt: parseChoicePrompt(screen) };
  } catch (e) {
    console.error(`Failed to parse screen of session ${session.id}:`, e.message);
    return { ok: true, screen, prompt: null };
  }
}

// --- 形式のずれ（format-drift.js）。Claude Code の描き方・状態ファイルが想定と変わった目印を画面に知らせる ---
const driftReporter = createDriftReporter({
  dataDir: DATA_DIR,
  onChange: (entries) => broadcast({ type: 'format_drift', entries }),
});
driftReporter.load().catch((e) => console.error('Failed to load format drift entries:', e.message));
// 選択肢の画面は status と描き直しが同期しないので 2 回続けて（約 8 秒）食い違ったときだけ報告する
const choiceDriftTracker = createMismatchTracker({ threshold: 2 });
// 状態ファイルの値は表示の遅れが無いので、食い違いが始まった 1 回目で報告する（続く間は報告しない）
const statusDriftTracker = createMismatchTracker({ threshold: 1 });

function reportDrift(session, drift, sample = null) {
  driftReporter
    .report({
      ...drift,
      version: session?.claudeVersion ?? null,
      sample,
      sessionLabel: session?.name ?? null,
    })
    .catch((e) => console.error('Failed to record format drift:', e.message));
}

setTmuxDriftHandler((session, drift, screen) => reportDrift(session, drift, screen));

// 判定するのはステータスファイルから読んだ生の値だけ（session.status はブリッジ自身が
// 'starting' / 'failed' を入れるので見ない）。claudePid が分からないセッションは判定しない
function checkStatusDrift(session) {
  const values = statusValuesForDrift(session);
  if (!values) return;
  for (const { field, drift } of checkStatusValues(values)) {
    if (statusDriftTracker.observe(`${session.id}:${field}`, drift?.signature ?? null)) reportDrift(session, drift);
  }
}

// タブを閉じる・切り離す・終了したときに、そのセッションの連続回数の記録を捨てる
function forgetSessionDrift(sessionId) {
  choiceDriftTracker.clear(`${sessionId}:choice`);
  statusDriftTracker.clear(`${sessionId}:status`);
  statusDriftTracker.clear(`${sessionId}:waitingFor`);
}

// キーを送ってから TUI が描き直すまでの待ち
const SCREEN_SETTLE_MS = 450;
// キーが効いていないように見えたとき、描き直しの遅れでないかを確かめるために追加で待つ時間
const KEY_EFFECT_RECHECK_MS = 1000;

// クライアントへ配った内容（sessionId -> JSON 文字列）。同じものを送り続けないための記録
const lastChoicePrompts = new Map();

// 回答直後に「まだ待ち」と見せないよう、そのセッションの status だけ先に更新する
async function refreshSessionStatus(session) {
  if (!session || session.claudePid == null) return;
  const { status, waitingFor, version } = await readStatusByPid(session.claudePid);
  session.status = status;
  session.waitingFor = waitingFor;
  session.rawStatus = { status, waitingFor };
  if (version) session.claudeVersion = version;
}

function broadcastChoicePrompt(session, prompt) {
  const payload = {
    type: 'choice_prompt',
    sessionId: session.id,
    waitingFor: session.waitingFor ?? null,
    prompt,
  };
  const json = JSON.stringify(payload);
  if (lastChoicePrompts.get(session.id) === json) return;
  lastChoicePrompts.set(session.id, json);
  broadcast(payload);
}

// --- /btw のオーバーレイ（btw-overlay.js）。回答は JSONL に残らず画面にしか出ないので、画面を読んで配る ---
// ブリッジから /btw を送ったときから、オーバーレイが閉じるか 3 分たつまで短い間隔で読む
// （busy 中に出した /btw は status が変わらず、waitingFor のポーリングでは拾えないため）
const btwWatch = createBtwWatch({ ttlMs: 3 * 60_000 });
// 開いていたものが 2 回続けて閉じて見えたときだけ閉じたと扱う（1 回の読み損ねでカードを消さない）
const btwCloseFilter = createBtwCloseFilter({ threshold: 2 });
const BTW_POLL_INTERVAL = 1_000;
// クライアントへ配った内容（sessionId -> { json, open }）。同じものを送り続けないための記録
const lastBtwOverlays = new Map();
// オーバーレイを操作するキー（閉じる・スクロール）。c / f / x / tab のホットキーは送らせない
const BTW_KEYS = new Set(['Escape', 'Up', 'Down']);

function btwPayload(session, overlay) {
  return { type: 'btw_overlay', sessionId: session.id, overlay };
}

function broadcastBtwOverlay(session, overlay) {
  const payload = btwPayload(session, overlay);
  const json = JSON.stringify(payload);
  if (lastBtwOverlays.get(session.id)?.json === json) return;
  lastBtwOverlays.set(session.id, { json, open: Boolean(overlay) });
  broadcast(payload);
}

// 画面からオーバーレイを読む。読めなかったら undefined（閉じたとは扱わない）
function btwOverlayOf(read) {
  if (!read?.ok) return undefined;
  try {
    return parseBtwOverlay(read.screen);
  } catch (e) {
    console.error('Failed to parse /btw overlay:', e.message);
    return null;
  }
}

// 画面を読んだ結果をオーバーレイの見張りに反映して配る。
// immediate はブリッジ自身が閉じた直後（btw_overlay_key）で、閉じたことをすぐ反映する
function applyBtwRead(session, read, { immediate = false } = {}) {
  const parsed = btwOverlayOf(read);
  if (parsed === undefined) return;
  const wasOpen = Boolean(lastBtwOverlays.get(session.id)?.open);
  const overlay = btwCloseFilter.filter(session.id, parsed, { wasOpen, immediate });
  if (overlay === undefined) return;
  btwWatch.observe(session.id, overlay);
  broadcastBtwOverlay(session, overlay);
}

// 選択肢とオーバーレイを、選択肢の「読み取れませんでした」カードが一瞬出ない順で配る。
// クライアントはオーバーレイが開いている間だけ選択肢の無い dialog open を隠すので、
// 開いたときはオーバーレイを先に、閉じたときは選択肢（待ちが解けた通知）を先に送る
function broadcastChoiceAndBtw(session, choicePrompt, btwRead, opts) {
  if (btwOverlayOf(btwRead)) {
    applyBtwRead(session, btwRead, opts);
    broadcastChoicePrompt(session, choicePrompt);
  } else {
    broadcastChoicePrompt(session, choicePrompt);
    applyBtwRead(session, btwRead, opts);
  }
}

// オーバーレイを読む必要があるか: /btw を送った直後の見張り中、TUI のモーダル（dialog open）、
// 前回開いていた（閉じたことを知るため）
function shouldReadBtw(session) {
  return (
    btwWatch.isWatching(session.id) ||
    session.waitingFor === 'dialog open' ||
    Boolean(lastBtwOverlays.get(session.id)?.open)
  );
}

async function refreshBtwOverlay(session, opts) {
  if (!session || typeof session.getScreenText !== 'function') return;
  applyBtwRead(session, await readChoiceScreen(session), opts);
}

function forgetBtwOverlay(sessionId) {
  btwWatch.clear(sessionId);
  btwCloseFilter.clear(sessionId);
  lastBtwOverlays.delete(sessionId);
}

// 見張り中のセッションだけ 1 秒ごとに読む（4 秒の statusInterval では回答の進み具合が遅れて見えるため）
let btwPolling = false;
const btwInterval = setInterval(async () => {
  if (btwPolling) return;
  const ids = btwWatch.ids();
  if (ids.length === 0) return;
  btwPolling = true;
  try {
    for (const id of ids) {
      const session = findSession(id);
      if (!session || typeof session.getScreenText !== 'function') {
        forgetBtwOverlay(id);
        continue;
      }
      await refreshBtwOverlay(session);
    }
  } finally {
    btwPolling = false;
  }
}, BTW_POLL_INTERVAL);
wss.on('close', () => clearInterval(btwInterval));

// 選択肢待ちのセッションだけ画面を読む（待っていなければ prompt を消す通知だけ出す）。
// /btw のオーバーレイを読む必要があるセッションも同じ画面で読む
async function pollChoicePrompts() {
  const sessions = [...sessionManager.activeSessions(), ...tmuxSessionManager.activeSessions()];
  for (const session of sessions) {
    const readBtw = shouldReadBtw(session);
    // "dialog open"（TUI のモーダル）でも従来どおり画面は読む（番号付きのメニューならカードで選べる）。
    // ずれの判定は checkChoicePrompt が input needed / permission prompt のときだけ行う
    const screen = session.waitingFor || readBtw ? await readChoiceScreen(session) : null;
    const read = session.waitingFor ? screen : null;
    const drift = read ? checkChoicePrompt({ waitingFor: session.waitingFor, read }) : null;
    // 画面を読めなかった回は数え直さず、前回までの連続を保つ
    if (!read || read.ok) {
      if (choiceDriftTracker.observe(`${session.id}:choice`, drift?.signature ?? null)) {
        reportDrift(session, drift, read.screen);
      }
    }
    if (readBtw) {
      broadcastChoiceAndBtw(session, read?.prompt ?? null, screen);
    } else {
      broadcastChoicePrompt(session, read?.prompt ?? null);
      broadcastBtwOverlay(session, null);
    }
  }
}

// `/branch` で分岐したら、分岐元（from）を開き直す（同じプロセスはもう分岐先を動かしているので、
// 分岐元を動かす・見る手段がタブから消えるため）。既定は tmux の新しい window で `claude --resume <from>` を
// 起こして tmux タブにし、tmux が使えない・失敗したとき、分岐元がどこかで起動中のときは閲覧タブにする
// （判定と手順は fork-parent.js の shouldOpenForkParent / createForkParentOpener）。
// どちらも session_opened は送らずアクティブタブを奪わない（openTmuxTab / openReadonlyTab）
const forkParentOpener = createForkParentOpener({
  listSessions: () => allSessions(),
  listRunning: () => listRunningSessions({ metaOnly: true }),
  sessionCwd: async ({ claudeSessionId, projectDir }) =>
    isValidProjectDir(projectDir) && /^[\w-]+$/.test(claudeSessionId || '')
      ? (await readSessionSummary(join(CLAUDE_PROJECTS_DIR, projectDir, `${claudeSessionId}.jsonl`))).cwd || null
      : null,
  // E2E の fixture サーバーは本物の tmux を触らないよう閲覧タブに倒す（playwright.config.js が設定する）
  resumeEnabled: process.env.CLAUDE_BRIDGE_FORK_PARENT_RESUME !== '0',
  resolveCwd: (args) => resolveResumeCwd(args),
  resumeInTmux: (args) => resumeInTmuxWindow(args),
  openTmuxTab: (args) => openTmuxTab({ ...args, claudePid: null }).session,
  openReadonlyTab: (args) => openReadonlyTab(args),
  onChange: () => broadcastSessionList(),
  onResumed: (pane, { claudeSessionId, cwd }) => {
    paneSnapshot = upsertPaneSnapshot(paneSnapshot, { ...pane, claudeSessionId, cwd });
    persistOpenTabs();
  },
  notifyError: (message) => broadcast({ type: 'home_error', message }),
  log: (message) => console.error(message),
});

// 起動していないセッションを tmux 側で起こす。PTY 直起動（resume_session）と違い
// ブリッジを落としても生き残り、ターミナルからも操作できる。
// window ができた時点でタブを開き、claude の起動を確かめるまで status を 'starting' にする
// （シェルの準備待ちに数秒かかるため）。起動後は refreshStatuses が pid を
// バックフィルしてステータスファイルの値（idle 等）に置き換える。
// tmux の `new-window -c` は存在しないディレクトリだと黙ってホームに落ちるので、
// cwd は resolveResumeCwd で確かめてから渡す（worktree が消えていれば元リポジトリへ）。
// errorInChat: チャットから呼んだとき。タブを開く前の失敗もチャットに出す（home_error はホームにしか出ない）
// onOpened: window ができてタブを開いた直後に呼ぶ
async function resumeInTmuxTab(ws, msg, { errorInChat = false, onOpened } = {}) {
  let resumedSession = null;
  const refuse = (message) => {
    if (errorInChat) sendTo(ws, { type: 'error', message });
    sendTo(ws, { type: 'home_error', message });
  };
  // /branch の分岐元を裏で tmux に起こしている最中なら、もう 1 本立てない（そちらのタブが開く）
  if (forkParentOpener.isOpening(msg.claudeSessionId)) {
    refuse('分岐元のセッションを tmux で再開している最中です');
    return;
  }
  // 一括再開は対象を最初に決めて 1 件ずつ起こすので、順番待ちのものもここでは起こさない
  if (resumingPendingIds.has(msg.claudeSessionId)) {
    refuse('このセッションは「まとめて再開」で tmux に再開している最中です');
    return;
  }
  try {
    let cwd = msg.cwd;
    if (cwd) {
      const resolvedCwd = await resolveResumeCwd({
        cwd,
        claudeSessionId: msg.claudeSessionId,
        projectDir: msg.projectDir,
      });
      cwd = resolvedCwd.cwd;
      if (resolvedCwd.relocated) {
        console.log(`resume_in_tmux: worktree が消えているので ${resolvedCwd.originalCwd} → ${cwd} で再開`);
        sendTo(ws, { type: 'home_notice', message: relocatedNotice(resolvedCwd) });
      }
    }
    await resumeInTmuxWindow({
      claudeSessionId: msg.claudeSessionId,
      cwd,
      onWindowCreated: (pane) => {
        resumedSession = attachTmuxPaneAsSession(ws, {
          paneId: pane.paneId,
          name: msg.name || pane.windowName,
          userNamed: msg.userNamed === true,
          cwd,
          target: pane.target,
          // claude はシェル経由で起動するので pid はまだ分からない
          claudePid: null,
          claudeSessionId: msg.claudeSessionId,
          status: 'starting',
        });
        onOpened?.();
      },
    });
  } catch (e) {
    console.error('resume_in_tmux failed:', e.message);
    const message = `tmux で再開できませんでした: ${e.message}`;
    // タブを開いた後の失敗はタブ側（状態ドットとチャット）で見せる
    if (resumedSession && resumedSession.claudePid == null) {
      resumedSession.status = 'failed';
      broadcastSessionList();
      sendTo(ws, { type: 'error', message });
    } else if (errorInChat) {
      sendTo(ws, { type: 'error', message });
    }
    sendTo(ws, { type: 'home_error', message });
  }
}

// tmux タブを外す（ペインと中のプロセスには触らない）
function detachTmuxTab(id) {
  jsonlWatcher.stopWatching(id);
  tmuxSessionManager.detachSession(id);
  lastChoicePrompts.delete(id);
  forgetBtwOverlay(id);
  forgetSessionDrift(id);
  broadcastSessionList();
}

const openSessionById = createSessionOpener({
  listSessions: () => allSessions(),
  listRunning: () => listRunningSessions({ metaOnly: true }),
  findSessions: (id) => findClaudeSessions(id),
  closeTab: (tab) => detachTmuxTab(tab.id),
});

function openForkParentTab(bridgeId, forkedFromId, from) {
  const file = jsonlWatcher.getTargetFile(bridgeId);
  // 分岐先の親は複製行の forkedFrom そのもの。読み直しを待たずに入れておく（分岐元のタブが既にあっても入れ子にするため）
  if (file && forkedFromId) forkParents.set(file, forkedFromId);
  broadcastSessionList();
  const child = findSession(bridgeId);
  forkParentOpener
    .open({
      forkedFromId,
      previousId: from,
      child: child ? { name: child.name, cwd: child.cwd, type: child.type, target: child.target } : null,
      // 分岐元は分岐先と同じ置き場にある（worktree で cwd から作るとずれるため、置き場をそのまま渡す）
      projectDir: file ? basename(dirname(file)) : undefined,
    })
    .catch((e) => console.error(`fork: 分岐元 ${from} を開けませんでした:`, e.message));
}

// `/branch`・`/clear` は同じ claude プロセス（pid 不変）のまま会話の ID を新しいものへ切り替える。
// ステータスファイルの sessionId（refreshStatuses が statusSessionId に持つ）と監視中の JSONL が
// 食い違ったら、監視を新しい JSONL へ付け替える。対象は pid を持つ tmux / 内蔵 PTY のタブだけ
// （閲覧タブは claude を持たない）。内蔵 PTY の Session は claudeSessionId を持たず sessions.json にも
// 残さないので、getSessionMeta（watcher）が唯一の正になる。付け替えたら true
function followSessionSwitches() {
  let switched = false;
  for (const session of [...sessionManager.activeSessions(), ...tmuxSessionManager.activeSessions()]) {
    const current = jsonlWatcher.getSessionMeta(session.id)?.claudeSessionId || null;
    const next = nextWatchedSessionId(current, session.statusSessionId);
    if (!next) continue;
    const bridgeId = session.id;
    const from = current;
    // 分岐（複製された元の会話が from のもの）なら、from のピンを分岐先へ写す（from は残す）。
    // /clear の新しい会話には複製行が無いので呼ばれない
    const onForked = (forkedFromId) => {
      // 分岐元を開き直す（開くかどうか・tmux か閲覧かの判定は shouldOpenForkParent。分岐元が from でなければ開かない）
      openForkParentTab(bridgeId, forkedFromId, from);
      if (forkedFromId !== from) return;
      try {
        const pins = storage.copyPinsForBranch(from, next);
        if (pins) broadcast({ type: 'pins_update', sessionId: bridgeId, pins });
      } catch (e) {
        console.error('pins: copy for branch failed:', e.message);
      }
    };
    if (!jsonlWatcher.switchSession(bridgeId, next, { onForked })) continue;
    console.log(`session ${session.id}: claude の会話が ${current} から ${next} へ切り替わったので監視を付け替える`);
    // 古い ID のペインのスナップショットを残すと、次の更新までに再起動したとき古い ID が再開待ちに入る
    paneSnapshot = removePaneSnapshot(paneSnapshot, current);
    switched = true;
  }
  return switched;
}

// セッションの busy/idle/waiting を定期的に最新化し、変化があればタブと選択肢カードへ反映
const STATUS_INTERVAL = 4_000;
const statusInterval = setInterval(async () => {
  const [tmuxChanged, ptyChanged] = await Promise.all([
    tmuxSessionManager.refreshStatuses(),
    sessionManager.refreshStatuses(),
  ]);
  const switched = followSessionSwitches();
  if (tmuxChanged || ptyChanged || switched) broadcastSessionList();
  for (const session of [...sessionManager.activeSessions(), ...tmuxSessionManager.activeSessions()]) {
    checkStatusDrift(session);
  }
  await pollChoicePrompts();
}, STATUS_INTERVAL);
wss.on('close', () => clearInterval(statusInterval));

// 新規作成ダイアログで人が名前を入れたか。ダイアログは空欄でもディレクトリ名で埋めて送るので、
// クライアントの nameFromUser も合わせて見る（server/tab-title.js）
function hasName(name) {
  return typeof name === 'string' && name.trim() !== '';
}

// タブ名を JSONL の最新のタイトルに合わせる（開いた直後はタイトルが無く `tmux: …` や最初の指示のままのため）。
// 決め方は server/tab-title.js（`/rename` 優先・人が付けた名前は残す）。
// readSessionTitle は mtime で覚えていて、全文は前回の続きから読むだけなので定期的に呼んでも重くない
const TAB_TITLE_INTERVAL = 10_000;
let refreshingTabTitles = false;
async function refreshTabTitles() {
  if (refreshingTabTitles) return;
  refreshingTabTitles = true;
  try {
    const sessions = [
      ...sessionManager.activeSessions(),
      ...tmuxSessionManager.activeSessions(),
      ...readonlySessionManager.activeSessions(),
    ];
    let ptyChanged = false;
    let changed = false;
    for (const session of sessions) {
      const meta = jsonlWatcher.getSessionMeta(session.id);
      if (!meta) continue;
      const titles = await readSessionTitle(
        join(CLAUDE_PROJECTS_DIR, meta.projectDir, `${meta.claudeSessionId}.jsonl`),
      );
      // 剥がす前の `/rename`（`-n`）の名前。ステータスファイルを持たない閲覧タブの親の解決に使う
      const rawCustomTitle = titles?.rawCustomTitle || null;
      if (titles && rawCustomTitle !== (session.jsonlClaudeName || null)) {
        session.jsonlClaudeName = rawCustomTitle;
        changed = true;
      }
      const name = nextTabName(session, titles);
      if (!name || name === session.name) continue;
      session.name = name;
      changed = true;
      if (sessionManager.getSession(session.id) === session) ptyChanged = true;
    }
    if (ptyChanged) sessionManager.persist();
    if (changed) broadcastSessionList();
  } catch (e) {
    console.error('tab titles: refresh failed:', e.message);
  } finally {
    refreshingTabTitles = false;
  }
}
const tabTitleInterval = setInterval(refreshTabTitles, TAB_TITLE_INTERVAL);
wss.on('close', () => clearInterval(tabTitleInterval));

// Claude のレート制限（5時間/7日ウィンドウの使用率）。bridge-statusline-tee.js が
// 横流ししたファイルを読むだけ（外部通信なし）なのでローカルファイル読みとして短い間隔で回す。
const RATE_LIMITS_INTERVAL = 15_000;
// { usage, fetchedAt } を保持。取得に失敗しても古い値は消さない（stale 表示を許容する）
let lastRateLimits = null;
// 直前にクライアントへ配った内容（JSON 文字列）。statusline が更新されない間は
// 同じ内容が続くので、変化があったときだけ broadcast する。
let lastRateLimitsJson = null;
// 失敗理由が変わったときだけログを出す（毎回吐いてログを埋めないため）
let lastRateLimitFailureReason = null;
async function pollRateLimits() {
  const result = await readRateLimits();
  if (result.ok) {
    lastRateLimits = { usage: result.usage, fetchedAt: result.fetchedAt };
    lastRateLimitFailureReason = null;
    const json = JSON.stringify({ usage: result.usage, fetchedAt: result.fetchedAt });
    if (json === lastRateLimitsJson) return;
    lastRateLimitsJson = json;
    broadcast({ type: 'rate_limits', usage: result.usage, fetchedAt: result.fetchedAt });
    return;
  }
  if (result.reason !== lastRateLimitFailureReason) {
    lastRateLimitFailureReason = result.reason;
    if (result.reason === 'no-file') {
      console.log('rate limits: statusline 連携が未設定です（npm run setup:statusline で登録してください）');
    } else {
      console.error(`rate limits: read failed (${result.reason})`);
    }
  }
}
pollRateLimits();
const rateLimitsInterval = setInterval(pollRateLimits, RATE_LIMITS_INTERVAL);
wss.on('close', () => clearInterval(rateLimitsInterval));

wss.on('connection', (ws) => {
  console.log('WebSocket client connected');
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  sendTo(ws, { type: 'server_hello', bootId: BOOT_ID });
  sendTo(ws, sessionListPayload());
  sendTo(ws, restorableTabsPayload());
  sendTo(ws, { type: 'format_drift', entries: driftReporter.list() });

  // 直近のレート制限情報があれば接続直後に送る（次のポーリングを待たせない）
  if (lastRateLimits) {
    sendTo(ws, {
      type: 'rate_limits',
      usage: lastRateLimits.usage,
      fetchedAt: lastRateLimits.fetchedAt,
    });
  }

  // 選択肢プロンプトの読み取り/送信で await するため async。
  // 各 case は自分で try/catch する（このハンドラの外に例外を投げない）
  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'new_session': {
        const sessionCwd = msg.cwd || process.env.HOME;
        const worktree = msg.worktree === true;
        let args;
        let prompt;
        try {
          args = buildNewSessionArgs({ worktree, worktreeName: msg.worktreeName, model: msg.model });
          prompt = normalizePrompt(msg.prompt);
          if (!existsSync(sessionCwd)) throw new Error(`作業ディレクトリがありません: ${sessionCwd}`);
          if (worktree && !(await isGitRepo(sessionCwd))) {
            throw new Error('-w（worktree）は git リポジトリのディレクトリでしか使えません');
          }
        } catch (err) {
          ws.send(JSON.stringify({ type: 'new_session_error', message: err.message }));
          break;
        }
        if (msg.launch === 'tmux') {
          await startNewSessionInTmux(ws, {
            name: msg.name,
            userNamed: msg.nameFromUser === true && hasName(msg.name),
            cwd: sessionCwd,
            worktree,
            worktreeName: msg.worktreeName,
            model: msg.model,
            prompt,
          });
          break;
        }
        const session = sessionManager.createSessionWithArgs({
          name: msg.name || 'New Session',
          userNamed: msg.nameFromUser === true && hasName(msg.name),
          cwd: sessionCwd,
          args: ptyArgs(args, prompt),
        });

        session.onOutput((data) => {
          broadcast({
            type: 'output',
            sessionId: session.id,
            data,
          });
        });

        session.onExit((code) => {
          jsonlWatcher.stopWatching(session.id);
          broadcast({
            type: 'session_exited',
            sessionId: session.id,
            code,
          });
        });

        // JSONL 監視開始。-w は worktree へ移るので、移り先の cwd が分かってから監視する
        const watch = (cwd) =>
          jsonlWatcher.startWatching({
            bridgeSessionId: session.id,
            cwd,
            onMessage: (chatMsg) => broadcast(chatMsg),
          });
        if (worktree) {
          waitForSessionCwd(session.claudePid).then((worktreeCwd) => {
            // 待っている間に終了した（自然終了でも sessions からは消えないので pid で見る）
            if (!sessionManager.getSession(session.id) || session.claudePid == null) return;
            if (worktreeCwd) session.cwd = worktreeCwd;
            watch(worktreeCwd || sessionCwd);
            broadcastSessionList();
          });
        } else {
          watch(sessionCwd);
        }

        ws.send(JSON.stringify({ type: 'session_opened', bridgeSessionId: session.id }));
        broadcastSessionList();
        break;
      }

      case 'input': {
        const session = findSession(msg.sessionId);
        if (session) {
          // 「届かない」調査用に到達だけ記録する（本文は残さない）
          console.log(`input -> ${String(msg.sessionId).slice(0, 8)} (${(msg.text || '').length} chars)`);
          // /btw は回答が画面にしか出ないので、送ったときから画面を短い間隔で読む
          if (isBtwCommand(msg.text) && typeof session.getScreenText === 'function') btwWatch.start(session.id);
          session.write(msg.text);
        } else {
          console.warn(`input: session ${msg.sessionId} not found or dead`);
          ws.send(
            JSON.stringify({
              type: 'error',
              message: 'セッションが見つかりません。新しいセッションを作成してください。',
              sessionId: msg.sessionId,
            }),
          );
        }
        break;
      }

      case 'resize': {
        const session = findSession(msg.sessionId);
        if (session) {
          session.resize(msg.cols, msg.rows);
        }
        break;
      }

      // いま画面に出ている選択肢プロンプトを読む（タブを開いた直後などの明示取得）
      case 'get_choice_prompt': {
        const session = findSession(msg.sessionId);
        if (!session) break;
        // 待ち状態のときだけ画面を読む（入力欄に番号付きリストを書いている最中などを
        // プロンプトと誤認しないため。判定は ~/.claude/sessions の waitingFor に任せる）
        await refreshSessionStatus(session);
        const screen = typeof session.getScreenText === 'function' ? await readChoiceScreen(session) : null;
        const prompt = session.waitingFor ? (screen?.prompt ?? null) : null;
        // /btw のオーバーレイも合わせて返す（リロード・タブ切替で重複抑止に阻まれずカードを戻すため）。
        // そのクライアントに送るだけで、配信の記録（lastBtwOverlays）も見張り（btwWatch）も触らない
        // （触ると、他のクライアントへの配信が重複抑止で止まり、1 回の読み損ねで見張りも止まるため）。
        // 選択肢より先に送る（dialog open の間に「読み取れませんでした」が一瞬出ないように）
        const btw = btwOverlayOf(screen);
        if (btw !== undefined) sendTo(ws, btwPayload(session, btw));
        sendTo(ws, {
          type: 'choice_prompt',
          sessionId: session.id,
          waitingFor: session.waitingFor ?? null,
          prompt,
        });
        // 明示取得の結果も記録しておき、直後のポーリングで同じものを送らないようにする
        lastChoicePrompts.set(
          session.id,
          JSON.stringify({
            type: 'choice_prompt',
            sessionId: session.id,
            waitingFor: session.waitingFor ?? null,
            prompt,
          }),
        );
        break;
      }

      // 選択肢プロンプトへの回答。keys は数字キー（選択/トグル）や Enter / Tab / Escape。
      // text があれば「番号キー → テキスト → Enter」の順で送る（"Type something" 用）。
      case 'answer_choice_prompt': {
        const session = findSession(msg.sessionId);
        if (!session || typeof session.sendChoiceKeys !== 'function') {
          sendTo(ws, {
            type: 'choice_prompt_error',
            sessionId: msg.sessionId,
            message: 'このセッションには選択肢を送れません（閲覧専用です）。',
          });
          break;
        }
        const keys = Array.isArray(msg.keys) ? msg.keys : [];
        // 単一選択への回答なら送る前の画面を覚えておき、キーが効いたか（画面が変わったか）を後で確かめる
        const before = session.waitingFor ? await readChoiceScreen(session) : null;
        const checkKeyEffect = before?.ok && isSingleSelectAnswer({ keys, text: msg.text, prompt: before.prompt });
        try {
          if (keys.length > 0) await session.sendChoiceKeys(keys);
          if (msg.text) {
            await session.sendChoiceText(msg.text);
            await session.sendChoiceKeys(['Enter']);
          }
        } catch (e) {
          console.error('answer_choice_prompt failed:', e.message);
          sendTo(ws, {
            type: 'choice_prompt_error',
            sessionId: msg.sessionId,
            message: `選択の送信に失敗しました: ${e.message}`,
          });
          break;
        }
        // 送信後は次の質問やレビュー画面に進んでいることがあるので読み直して配る
        await new Promise((r) => setTimeout(r, SCREEN_SETTLE_MS));
        await refreshSessionStatus(session);
        // 送信後に観測した status（待ちが一度でも解けていれば、キーは効いて次の待ちに進んだとみなす）
        const observed = [session.rawStatus?.status ?? null];
        let after = session.waitingFor ? await readChoiceScreen(session) : null;
        if (checkKeyEffect && after?.ok) {
          const effect = () =>
            checkChoiceKeyEffect({
              keys,
              text: msg.text,
              before: before.prompt,
              after: after.prompt,
              observedStatuses: observed,
            });
          if (effect()) {
            // 描き直しが遅れているだけのことがあるので、もう一度待って読み直してから決める
            await new Promise((r) => setTimeout(r, KEY_EFFECT_RECHECK_MS));
            await refreshSessionStatus(session);
            observed.push(session.rawStatus?.status ?? null);
            after = session.waitingFor ? await readChoiceScreen(session) : null;
            const drift = after?.ok ? effect() : null;
            if (drift) reportDrift(session, drift, after.screen);
          }
        }
        broadcastChoicePrompt(session, after?.prompt ?? null);
        // 入力欄の Esc ボタンで /btw のオーバーレイを閉じたときにカードを消す（busy 中は waitingFor が無い）
        if (shouldReadBtw(session)) await refreshBtwOverlay(session, { immediate: true });
        broadcastSessionList();
        break;
      }

      // /btw のオーバーレイの操作（閉じる・スクロール）。カードが古いまま押されたときに、
      // 作業中の claude へ Escape（中断になり得る）を送らないよう、送る直前に画面を読んで
      // オーバーレイが開いているときだけ送る
      case 'btw_overlay_key': {
        // 画面の判定とキーの送信は、セッションの write と同じ鎖の中で行う（sendBtwKeys）。
        // 入力前の Escape・連打と入れ違って、入力欄に戻った claude へ Escape が届かないように。
        // 直前にブリッジが Escape を送っていれば、2 回目の Escape は送らない（escape guard）
        const session = findSession(msg.sessionId);
        const keys = Array.isArray(msg.keys) ? msg.keys : [];
        if (
          !session ||
          typeof session.sendBtwKeys !== 'function' ||
          keys.length === 0 ||
          !keys.every((k) => BTW_KEYS.has(k))
        ) {
          break;
        }
        let result;
        try {
          result = await session.sendBtwKeys(keys);
        } catch (e) {
          console.error('btw_overlay_key failed:', e.message);
          break;
        }
        // 送ったときだけ描き直しを待つ。もう閉じていた（ターミナル側で閉じた等）なら、キーは送らずカードだけ消す
        if (result.sent) await new Promise((r) => setTimeout(r, SCREEN_SETTLE_MS));
        // 閉じると dialog open が解けるので、タブの状態と選択肢カードも合わせる
        await refreshSessionStatus(session);
        const after = await readChoiceScreen(session);
        broadcastChoiceAndBtw(session, session.waitingFor ? after.prompt : null, after, { immediate: true });
        broadcastSessionList();
        break;
      }

      case 'kill_session': {
        jsonlWatcher.stopWatching(msg.sessionId);
        sessionManager.killSession(msg.sessionId);
        lastChoicePrompts.delete(msg.sessionId);
        forgetBtwOverlay(msg.sessionId);
        forgetSessionDrift(msg.sessionId);
        broadcastSessionList();
        break;
      }

      case 'restart_session': {
        const restarted = sessionManager.restartSession(msg.sessionId);
        if (restarted) {
          restarted.onOutput((data) => {
            broadcast({
              type: 'output',
              sessionId: restarted.id,
              data,
            });
          });
          restarted.onExit((code) => {
            broadcast({
              type: 'session_exited',
              sessionId: restarted.id,
              code,
            });
          });
        }
        broadcastSessionList();
        break;
      }

      case 'remove_past_session': {
        sessionManager.removePastSession(msg.sessionId);
        broadcastSessionList();
        break;
      }

      // --- ピン（後から見返すメッセージのしおり。送信はしない）---
      case 'get_pins': {
        const key = sessionKeyOf(msg);
        ws.send(
          JSON.stringify({
            type: 'pins_update',
            sessionId: msg.sessionId,
            pins: key ? storage.loadPins(key) : [],
          }),
        );
        break;
      }

      case 'pin_message': {
        // 対象は JSONL の uuid。抜粋は一覧表示用（メッセージが読み込まれていなくても中身が分かるように）
        const key = sessionKeyOf(msg);
        const messageUuid = sanitizePinUuid(msg.messageUuid);
        if (!key || !messageUuid) break;
        const pins = storage.loadPins(key);
        if (!pins.some((p) => p.messageUuid === messageUuid)) {
          pins.push({
            messageUuid,
            role: msg.role === 'human' ? 'human' : 'assistant',
            // 一覧の見出し（サブエージェントの報告などは「You」ではなく送り手を出す）
            label: typeof msg.label === 'string' ? msg.label.slice(0, 60) : null,
            excerpt: typeof msg.excerpt === 'string' ? msg.excerpt.slice(0, PIN_EXCERPT_MAX) : '',
            messageTimestamp: typeof msg.messageTimestamp === 'string' ? msg.messageTimestamp : null,
            pinnedAt: new Date().toISOString(),
          });
          storage.savePins(key, pins);
        }
        ws.send(JSON.stringify({ type: 'pins_update', sessionId: msg.sessionId, pins }));
        break;
      }

      case 'unpin_message': {
        const key = sessionKeyOf(msg);
        if (!key) break;
        const current = storage.loadPins(key);
        const pins = current.filter((p) => p.messageUuid !== msg.messageUuid);
        if (pins.length !== current.length) storage.savePins(key, pins);
        ws.send(JSON.stringify({ type: 'pins_update', sessionId: msg.sessionId, pins }));
        break;
      }

      // --- レビュー（セッション横断の pending review → Submit で一括送信）---
      case 'get_review': {
        const key = sessionKeyOf(msg);
        ws.send(
          JSON.stringify({
            type: 'review_update',
            sessionId: msg.sessionId,
            items: key ? storage.loadReviewDraft(key).items : [],
          }),
        );
        break;
      }

      case 'save_review': {
        // 送信前の下書きを保存（追加/編集/削除のたびに items 全体で上書き）。
        const key = sessionKeyOf(msg);
        if (!key) break;
        const items = (Array.isArray(msg.items) ? msg.items : []).map((it) => ({
          id: it?.id || `r-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: typeof it?.text === 'string' ? it.text : '',
          // レビュー項目が指す対象（引用＋位置）。無ければ位置なしの指摘。
          anchor: it?.anchor && typeof it.anchor === 'object' ? it.anchor : null,
        }));
        storage.saveReviewDraft(key, { items, updatedAt: new Date().toISOString() });
        ws.send(JSON.stringify({ type: 'review_update', sessionId: msg.sessionId, items }));
        break;
      }

      case 'submit_review': {
        // pending review を一括送信。送信先はサーバーが対象セッション種別で出し分ける:
        // readonly → inbox（agent 側フックが取り込む） / それ以外（PTY あり）→ session.write。
        // requestId: どの送信の結果かをクライアントが突き合わせるために返す（差分ドロワーは成功した分だけ下書きを消す）
        const requestId =
          typeof msg.requestId === 'string' && /^[\w-]{1,64}$/.test(msg.requestId) ? msg.requestId : undefined;
        const key = sessionKeyOf(msg);
        if (!key) {
          ws.send(JSON.stringify({ type: 'submit_review_result', ok: false, requestId }));
          break;
        }
        // 各項目を「対象（引用）について: 指摘本文」に整形する。anchor があれば引用を前置。
        const items = (Array.isArray(msg.items) ? msg.items : [])
          .map((it) => {
            const note = typeof it?.text === 'string' ? it.text.trim() : '';
            if (!note) return null;
            const quote = it?.anchor?.quote ? String(it.anchor.quote).trim() : '';
            return quote ? `「${quote}」について:\n${note}` : note;
          })
          .filter(Boolean);
        if (items.length === 0) {
          ws.send(JSON.stringify({ type: 'submit_review_result', ok: false, requestId }));
          break;
        }
        const body =
          items.length === 1
            ? `[レビュー] ${items[0]}`
            : `[レビュー ${items.length}件]\n${items.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;

        const session = findSession(msg.sessionId);
        let ok = false;
        try {
          if (session?.agent === 'codex') {
            // inbox を読むのは Claude Code のフックだけなので、書いても Codex には届かない
            throw new Error('Codex の会話には送信できません（閲覧のみ）');
          } else if (session?.type === 'readonly') {
            // readonly は PTY を持たないため inbox 経由（宛先は claudeSessionId）
            storage.appendInbox(session.claudeSessionId || key, { text: body });
            ok = true;
          } else if (session) {
            session.write(body + '\r');
            ok = true;
          }
        } catch (e) {
          console.error('submit_review failed:', e.message);
        }

        // keepDraft: Review パネル以外（差分ドロワー）からの送信。パネルの下書きは別物なので消さない
        if (ok && msg.keepDraft !== true) {
          // 送信できたら下書きをクリアして同期
          storage.saveReviewDraft(key, { items: [], updatedAt: new Date().toISOString() });
          ws.send(JSON.stringify({ type: 'review_update', sessionId: msg.sessionId, items: [] }));
        }
        ws.send(
          JSON.stringify({
            type: 'submit_review_result',
            ok,
            via: session?.type === 'readonly' ? 'inbox' : 'pty',
            count: items.length,
            requestId,
          }),
        );
        break;
      }

      case 'list_claude_sessions': {
        listClaudeSessions({ limit: msg.limit || 30 }).then((claudeSessions) => {
          ws.send(
            JSON.stringify({
              type: 'claude_sessions',
              sessions: claudeSessions,
            }),
          );
        });
        break;
      }

      case 'find_claude_sessions': {
        // 新規作成ダイアログの「既存セッションを再開」で session ID を打ったとき。
        // 一覧（直近 30 件）に無い古いセッションも ID の前方一致で探す
        const query = typeof msg.query === 'string' ? msg.query : '';
        findClaudeSessions(query)
          .then((sessions) => ws.send(JSON.stringify({ type: 'claude_sessions_found', query, sessions })))
          .catch((e) => {
            console.error('find_claude_sessions failed:', e.message);
            ws.send(JSON.stringify({ type: 'claude_sessions_found', query, sessions: [] }));
          });
        break;
      }

      case 'list_recent_dirs': {
        // 新規セッションの作業ディレクトリ候補（直近 90 日のセッションの cwd をユニークに）
        listRecentDirs({ days: 90 })
          .then((dirs) => ws.send(JSON.stringify({ type: 'recent_dirs', home: process.env.HOME || '', dirs })))
          .catch(() => ws.send(JSON.stringify({ type: 'recent_dirs', home: process.env.HOME || '', dirs: [] })));
        break;
      }

      case 'load_session_history': {
        const isCodex = findSession(msg.sessionId)?.agent === 'codex';
        const loadHistory = isCodex
          ? loadCodexHistory(msg.claudeSessionId)
          : loadSessionHistory(msg.claudeSessionId, msg.projectDir);
        loadHistory.then((history) => {
          ws.send(
            JSON.stringify({
              type: 'session_history',
              // どのタブ宛の履歴かをクライアントが判別できるよう bridge 側 ID も返す
              bridgeSessionId: msg.sessionId,
              claudeSessionId: msg.claudeSessionId,
              messages: history,
            }),
          );
        });
        break;
      }

      case 'resume_session': {
        // cwd が消えている（worktree 削除済み）と node-pty もホームで起動してしまうので先に確かめる
        let resumeCwd = process.env.HOME;
        if (msg.cwd) {
          try {
            const resolvedCwd = await resolveResumeCwd({
              cwd: msg.cwd,
              claudeSessionId: msg.claudeSessionId,
              projectDir: msg.projectDir,
            });
            resumeCwd = resolvedCwd.cwd;
            if (resolvedCwd.relocated) {
              console.log(`resume_session: worktree が消えているので ${resolvedCwd.originalCwd} → ${resumeCwd} で再開`);
              sendTo(ws, { type: 'home_notice', message: relocatedNotice(resolvedCwd) });
            }
          } catch (e) {
            const message = `再開できませんでした: ${e.message}`;
            sendTo(ws, { type: 'home_error', message });
            sendTo(ws, { type: 'error', message });
            break;
          }
        }
        const session = sessionManager.createSessionWithArgs({
          name: msg.name || `Resume: ${msg.claudeSessionId.slice(0, 8)}`,
          cwd: resumeCwd,
          args: ['--resume', msg.claudeSessionId],
        });
        dropPending(msg.claudeSessionId);

        session.onOutput((data) => {
          broadcast({
            type: 'output',
            sessionId: session.id,
            data,
          });
        });

        session.onExit((code) => {
          jsonlWatcher.stopWatching(session.id);
          broadcast({
            type: 'session_exited',
            sessionId: session.id,
            code,
          });
        });

        // JSONL 監視開始（resume なのでセッション ID 既知）
        jsonlWatcher.startWatching({
          bridgeSessionId: session.id,
          cwd: resumeCwd,
          resumeSessionId: msg.claudeSessionId,
          onMessage: (chatMsg) => broadcast(chatMsg),
        });

        ws.send(JSON.stringify({ type: 'session_opened', bridgeSessionId: session.id }));
        broadcastSessionList();
        break;
      }

      case 'get_buffer': {
        const session = findSession(msg.sessionId);
        if (session) {
          Promise.resolve(session.getOutputBuffer()).then((data) => {
            ws.send(
              JSON.stringify({
                type: 'output_buffer',
                sessionId: msg.sessionId,
                data,
              }),
            );
          });
        }
        break;
      }

      case 'list_tmux_panes': {
        listClaudeTmuxPanes()
          .then((panes) => enrichPanesWithSessionMeta(panes))
          .then((panes) => {
            ws.send(
              JSON.stringify({
                type: 'tmux_panes',
                panes,
              }),
            );
          });
        break;
      }

      case 'list_running_sessions': {
        // ホーム画面用: 今マシン上で起動している Claude セッション一覧
        // （~/.claude/sessions/*.json ＋ 生存 PID）。ブリッジのタブとは独立した情報で、
        // どれがタブとして開かれているかの突合はクライアント側で行う。
        listRunningSessions().then((running) => {
          ws.send(JSON.stringify({ type: 'running_sessions', sessions: running }));
        });
        break;
      }

      case 'list_recent_sessions': {
        // ホーム画面用: 直近 days 日に更新された Claude セッション（終了済みも含む）。
        // 起動中セッションとの重複除去はクライアント側で行う。
        const days = clampDays(msg.days);
        const starred = sanitizeSessionIds(msg.starred);
        const period = sanitizePeriod(msg.period);
        // `claude -p` のセッションは既定で除外し、クライアントが明示したときだけ含める
        const includeHeadless = msg.includeHeadless === true;
        // 期間指定のときは活動グラフと同じ日別集計で「その期間に動いたセッション」を出し、
        // mtime の期間フィルタの代わりに使う（既に絞り込み済みなので上限だけ掛ける）
        const load = period
          ? listActiveSessionIds(period).then((sessionIds) =>
              listRecentSessions({ days, limit: 500, includeSessionIds: starred, sessionIds, includeHeadless }),
            )
          : listRecentSessions({ days, limit: recentSessionLimit(days), includeSessionIds: starred, includeHeadless });
        // Codex の会話も同じ一覧に混ぜる。読めなくても Claude 側の一覧は出す
        const loadCodex = listRecentCodexSessions({
          days,
          limit: period ? 500 : recentSessionLimit(days),
          includeSessionIds: starred,
          period,
          includeHeadless,
        }).catch((err) => {
          console.error('[codex] 一覧を読めませんでした:', err.message);
          return [];
        });
        Promise.all([load, loadCodex])
          .then(([claude, codex]) => {
            const recent = [...claude, ...codex].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
            ws.send(
              JSON.stringify({
                type: 'recent_sessions',
                days,
                includeHeadless,
                ...(period ? { period } : {}),
                sessions: recent,
              }),
            );
          })
          .catch((err) => {
            ws.send(
              JSON.stringify({ type: 'home_error', message: `直近セッションの取得に失敗しました: ${err.message}` }),
            );
          });
        break;
      }

      case 'search_sessions': {
        // ホームの「会話の中身を検索」。索引を作っている途中なら、入っている分の結果に進み具合を添えて返す
        // query は受け取ったまま返す（クライアントが今の検索語の応答かを見分けるのに使う）
        const query = typeof msg.query === 'string' ? msg.query : '';
        const reply = (payload) => ws.send(JSON.stringify({ type: 'session_search', query, ...payload }));
        if (!searchIndex) {
          reply({ sessions: [], total: 0, indexing: null, error: '検索の索引を開けませんでした' });
          break;
        }
        searchIndex
          .refreshAndSearch(query, { includeHeadless: msg.includeHeadless === true })
          .then(reply)
          .catch((err) =>
            reply({ sessions: [], total: 0, indexing: null, error: `検索に失敗しました: ${err.message}` }),
          );
        break;
      }

      case 'get_search_context': {
        // 検索結果で選んでいるセッションの、当たった発言の前後のやり取り。key はそのまま返す（応答の突き合わせ用）
        const reply = (payload) => ws.send(JSON.stringify({ type: 'search_context', key: msg.key, ...payload }));
        try {
          reply({ groups: searchIndex ? searchIndex.context(msg.query, msg.messageIds) : [] });
        } catch (err) {
          reply({ groups: [], error: `前後のやり取りを読めませんでした: ${err.message}` });
        }
        break;
      }

      case 'list_activity_heatmap': {
        // ホーム画面の草。初回は JSONL を全走査するので数秒かかるが、
        // 以降はファイル単位キャッシュの差分だけ読む（activity-heatmap.js）。
        getActivityHeatmap({ days: clampHeatmapDays(msg.days) })
          .then((heatmap) => {
            ws.send(JSON.stringify({ type: 'activity_heatmap', ...heatmap }));
          })
          .catch((err) => {
            ws.send(JSON.stringify({ type: 'home_error', message: `活動量の集計に失敗しました: ${err.message}` }));
          });
        break;
      }

      case 'list_activity_calendar': {
        // ホーム画面の週間カレンダー。草と同じファイル単位キャッシュの 10 分枠集計から切り出す
        const range = sanitizeCalendarRange(msg.fromMs, msg.toMs);
        if (!range) {
          ws.send(JSON.stringify({ type: 'home_error', message: 'カレンダーの期間が不正です' }));
          break;
        }
        getActivityCalendar(range)
          .then((calendar) => {
            ws.send(JSON.stringify({ type: 'activity_calendar', ...calendar }));
          })
          .catch((err) => {
            ws.send(JSON.stringify({ type: 'home_error', message: `カレンダーの集計に失敗しました: ${err.message}` }));
          });
        break;
      }

      case 'get_analytics': {
        // Analytics 画面。ファイル単位のキャッシュを持ち、追記分だけ読む（analytics.js）
        getAnalytics()
          .then((analytics) => {
            ws.send(JSON.stringify({ type: 'analytics', ...analytics }));
          })
          .catch((err) => {
            ws.send(JSON.stringify({ type: 'home_error', message: `Analytics の集計に失敗しました: ${err.message}` }));
          });
        break;
      }

      case 'get_session_turns': {
        // ホームの「セッション詳細」。JSONL を全文読むので、パネルを開いたときだけ呼ばれる。
        // パスはクライアントから受け取らず、検証した projectDir と sessionId から組み立てる
        const { sessionId, projectDir } = msg;
        if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId) || !isValidProjectDir(projectDir)) {
          ws.send(JSON.stringify({ type: 'session_turns', sessionId, error: 'セッションの指定が不正です' }));
          break;
        }
        const filePath = join(CLAUDE_PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
        // git の突き合わせに使う cwd も JSONL に書かれたものを使う（クライアントの値は使わない）
        readSessionSummary(filePath)
          .then((summary) => readSessionTurns(filePath, { cwd: summary.cwd }))
          .then((result) => {
            ws.send(JSON.stringify({ type: 'session_turns', sessionId, ...result }));
          })
          .catch((err) => {
            ws.send(
              JSON.stringify({
                type: 'session_turns',
                sessionId,
                error: `ターン詳細を読めませんでした: ${err.message}`,
              }),
            );
          });
        break;
      }

      case 'get_session_insight': {
        // セッション詳細の「サブエージェント」「コンテキスト」タブ。本体とサブエージェントの JSONL を全文読むので、
        // タブを開いたときだけ呼ばれる。get_session_turns と同じく、パスは検証した値から組み立てる
        const { sessionId, projectDir } = msg;
        if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId) || !isValidProjectDir(projectDir)) {
          ws.send(JSON.stringify({ type: 'session_insight', sessionId, error: 'セッションの指定が不正です' }));
          break;
        }
        readSessionInsight({ projectDir, sessionId })
          .then((result) => ws.send(JSON.stringify({ type: 'session_insight', sessionId, ...result })))
          .catch((err) =>
            ws.send(
              JSON.stringify({ type: 'session_insight', sessionId, error: `詳細を読めませんでした: ${err.message}` }),
            ),
          );
        break;
      }

      case 'get_session_recent': {
        // ホームの行リストの「直近のやりとり」ポップオーバー。ホバーで開いたときだけ呼ばれる。
        // get_session_turns と同じく、パスはクライアントから受け取らず検証した値から組み立てる
        const { sessionId, projectDir } = msg;
        if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId) || !isValidProjectDir(projectDir)) {
          ws.send(JSON.stringify({ type: 'session_recent', sessionId, error: 'セッションの指定が不正です' }));
          break;
        }
        const filePath = join(CLAUDE_PROJECTS_DIR, projectDir, `${sessionId}.jsonl`);
        readRecentExchanges(filePath)
          .then((result) => {
            ws.send(JSON.stringify({ type: 'session_recent', sessionId, ...result }));
          })
          .catch((err) => {
            ws.send(
              JSON.stringify({
                type: 'session_recent',
                sessionId,
                error: `直近のやりとりを読めませんでした: ${err.message}`,
              }),
            );
          });
        break;
      }

      case 'attach_tmux_pane': {
        attachTmuxPaneAsSession(ws, {
          paneId: msg.paneId,
          name: msg.name,
          cwd: msg.cwd,
          target: msg.target,
          claudePid: msg.claudePid,
          claudeSessionId: msg.claudeSessionId,
          status: msg.status,
          waitingFor: msg.waitingFor,
        });
        break;
      }

      case 'resume_in_tmux': {
        await resumeInTmuxTab(ws, msg);
        break;
      }

      case 'open_session_by_id': {
        // 本文中の session ID のクリック。失敗は今見ているチャットとホームの両方に出す
        await openSessionById(msg.claudeSessionId, {
          activate: (tab) => sendTo(ws, { type: 'session_opened', bridgeSessionId: tab.id }),
          attach: (r, { name, userNamed }) =>
            attachTmuxPaneAsSession(ws, {
              paneId: r.paneId,
              name,
              userNamed,
              cwd: r.cwd,
              target: r.tmuxTarget,
              claudePid: r.pid,
              claudeSessionId: r.sessionId,
              status: r.status,
              waitingFor: r.waitingFor,
            }),
          resume: (target, { onOpened }) => resumeInTmuxTab(ws, target, { errorInChat: true, onOpened }),
          notify: (message) => {
            sendTo(ws, { type: 'error', message });
            sendTo(ws, { type: 'home_error', message });
          },
        });
        break;
      }

      case 'spawn_child_session': {
        // サイドバーの Fork。親（msg.sessionId）の paneId / claudeSessionId / cwd はサーバー側の値だけを使う。
        // 失敗はアクティブなチャット（親に留まっている）とホームの両方に出す
        const notify = (message) => {
          sendTo(ws, { type: 'error', message });
          sendTo(ws, { type: 'home_error', message });
        };
        childSpawner
          .spawn({ parentTabId: msg.sessionId, title: msg.title }, { notify })
          .catch((e) => notify(`子セッションを起こせませんでした: ${e.message}`));
        break;
      }

      case 'detach_tmux_pane': {
        detachTmuxTab(msg.sessionId);
        break;
      }

      case 'terminate_tmux_session': {
        // tmux 上の claude を終了してペインごと閉じる（detach_tmux_pane は切り離すだけ）。
        // タブから来たら paneId / claudeSessionId はクライアントの値ではなくサーバー側から引く。
        // ホームの起動中カード（タブ未オープン）からは paneId + claudeSessionId を受ける。
        // 実際に kill するかは killClaudePane() が直前の照合で決める
        // タブの ⏻ はホーム表示中でも押せる（error はアクティブなチャットにしか出ない）ので、
        // タブからの失敗は error と home_error の両方で返す
        const fromTab = Boolean(msg.sessionId);
        const fail = (message) => {
          if (fromTab) sendTo(ws, { type: 'error', message });
          sendTo(ws, { type: 'home_error', message });
        };
        try {
          let paneId = msg.paneId;
          let claudeSessionId = msg.claudeSessionId || null;
          let expectedPid = null;
          // ホームからの要求はセッション ID の照合を必須にする
          if (!fromTab && !claudeSessionId) {
            fail('終了するセッションの ID がありません');
            break;
          }
          if (fromTab) {
            const tab = tmuxSessionManager.getSession(msg.sessionId);
            if (!tab) {
              fail('終了する tmux タブが見つかりません');
              break;
            }
            // tmux サーバーを立て直すと paneId が振り直され、古いタブが別の claude のペインを
            // 指していることがある。ID が未解決でも claudePid で照合できるよう両方渡す
            // （どちらも無ければ killClaudePane が拒否する）
            paneId = tab.paneId;
            claudeSessionId = tab.claudeSessionId || jsonlWatcher.getSessionMeta(tab.id)?.claudeSessionId || null;
            expectedPid = tab.claudePid != null ? Number(tab.claudePid) : null;
          }
          const killed = await killClaudePane({ paneId, claudeSessionId, expectedPid });
          claudeSessionId = claudeSessionId || killed.sessionId || null;

          // 終了した claude を指していたタブだけ閉じる（ホームから終了してもタブが開いていることがある）。
          // paneId だけで選ぶと、振り直された同じ %N を指す無関係な古いタブまで閉じてしまう
          const closedSessionIds = tmuxSessionManager
            .activeSessions()
            .filter(
              (s) =>
                s.paneId === paneId &&
                (s.id === msg.sessionId ||
                  s.claudePid === killed.pid ||
                  jsonlWatcher.getSessionMeta(s.id)?.claudeSessionId === killed.sessionId),
            )
            .map((s) => s.id);
          for (const id of closedSessionIds) {
            jsonlWatcher.stopWatching(id);
            tmuxSessionManager.detachSession(id);
            lastChoicePrompts.delete(id);
            forgetBtwOverlay(id);
            forgetSessionDrift(id);
          }
          paneSnapshot = removePaneSnapshot(paneSnapshot, claudeSessionId);
          dropPending(claudeSessionId);
          persistOpenTabs();
          broadcastSessionList();
          broadcast({ type: 'tmux_session_terminated', paneId, claudeSessionId, closedSessionIds });
        } catch (e) {
          console.error('terminate_tmux_session failed:', e.message);
          fail(`claude を終了できませんでした: ${e.message}`);
        }
        break;
      }

      case 'open_readonly_session': {
        // claude プロセスを起動せず、既存セッションの JSONL を読むだけのビュー
        if (msg.agent === 'codex') {
          try {
            const found = await findCodexSession(msg.claudeSessionId);
            if (!found) throw new Error('会話のログが見つかりません');
            const tab = openReadonlyTab({
              name: msg.name || found.title,
              cwd: found.cwd,
              claudeSessionId: msg.claudeSessionId,
              agent: 'codex',
            });
            // 履歴はタブを開いたクライアントが load_session_history で取りに来る
            sendTo(ws, { type: 'session_opened', bridgeSessionId: tab.id });
            broadcastSessionList();
          } catch (e) {
            sendTo(ws, { type: 'home_error', message: `Codex の会話を開けませんでした: ${e.message}` });
          }
          break;
        }
        // projectDir 未指定なら cwd から導出する
        const roProjectDir = msg.projectDir || cwdToProjectDir(msg.cwd || '');
        const session = openReadonlyTab({
          name: msg.name,
          cwd: msg.cwd,
          claudeSessionId: msg.claudeSessionId,
          projectDir: roProjectDir,
        });

        // 履歴を読み込んで送る（プロセスは起動しない）
        loadSessionHistory(msg.claudeSessionId, roProjectDir)
          .then((history) => {
            ws.send(
              JSON.stringify({
                type: 'session_history',
                bridgeSessionId: session.id,
                messages: history,
              }),
            );
          })
          .catch((e) => {
            console.error('readonly history load failed:', e.message);
          });

        ws.send(JSON.stringify({ type: 'session_opened', bridgeSessionId: session.id }));
        broadcastSessionList();
        break;
      }

      case 'close_readonly_session': {
        jsonlWatcher.stopWatching(msg.sessionId);
        codexWatcher.stop(msg.sessionId);
        readonlySessionManager.remove(msg.sessionId);
        broadcastSessionList();
        break;
      }

      case 'send_to_agent': {
        // フックベース送信: 対象セッションの inbox に書くだけ（agent 側フックが取り込む）
        const items = (Array.isArray(msg.comments) ? msg.comments : [])
          .map((c) => (typeof c === 'string' ? c.trim() : ''))
          .filter(Boolean);
        if (!msg.claudeSessionId || items.length === 0) {
          ws.send(JSON.stringify({ type: 'send_to_agent_result', ok: false }));
          break;
        }
        const text = items.length === 1 ? items[0] : items.map((t, i) => `[コメント${i + 1}] ${t}`).join('\n');
        try {
          storage.appendInbox(msg.claudeSessionId, { text });
          ws.send(JSON.stringify({ type: 'send_to_agent_result', ok: true }));
        } catch (e) {
          console.error('send_to_agent failed:', e.message);
          ws.send(
            JSON.stringify({
              type: 'send_to_agent_result',
              ok: false,
              error: e.message,
            }),
          );
        }
        break;
      }

      // セッションが起動したサブエージェント（Agent ツール）の一覧。
      // 情報源は <projectDir>/<claudeSessionId>/subagents/ なので readonly でも動く。
      case 'list_subagent_tasks': {
        try {
          const target = resolveClaudeTarget(findSession(msg.sessionId));
          const tasks = target ? await listSubagentTasks(target) : [];
          sendTo(ws, { type: 'subagent_tasks', sessionId: msg.sessionId, tasks });
        } catch (e) {
          console.error('list_subagent_tasks failed:', e.message);
          sendTo(ws, { type: 'subagent_tasks', sessionId: msg.sessionId, tasks: [] });
        }
        break;
      }

      case 'get_subagent_transcript': {
        try {
          const target = resolveClaudeTarget(findSession(msg.sessionId));
          const messages = target ? await readSubagentTranscript({ ...target, agentId: msg.agentId }) : null;
          if (!messages) {
            sendTo(ws, {
              type: 'subagent_transcript',
              sessionId: msg.sessionId,
              agentId: msg.agentId,
              status: null,
              messages: [],
              error: 'サブエージェントの会話を読み込めませんでした。',
            });
            break;
          }
          const tasks = await listSubagentTasks(target);
          sendTo(ws, {
            type: 'subagent_transcript',
            sessionId: msg.sessionId,
            agentId: msg.agentId,
            status: tasks.find((t) => t.agentId === msg.agentId)?.status ?? null,
            messages,
          });
        } catch (e) {
          console.error('get_subagent_transcript failed:', e.message);
          sendTo(ws, {
            type: 'subagent_transcript',
            sessionId: msg.sessionId,
            agentId: msg.agentId,
            status: null,
            messages: [],
            error: `サブエージェントの会話を読み込めませんでした: ${e.message}`,
          });
        }
        break;
      }

      // 実行中／終了済みの Bash 出力の一覧。情報源は tmp 配下の tasks/*.output なので
      // subagent と同じく readonly でも動く。
      case 'list_shell_tasks': {
        try {
          const target = resolveClaudeTarget(findSession(msg.sessionId));
          const tasks = target ? await listShellTasks(target) : [];
          sendTo(ws, { type: 'shell_tasks', sessionId: msg.sessionId, tasks });
        } catch (e) {
          console.error('list_shell_tasks failed:', e.message);
          sendTo(ws, { type: 'shell_tasks', sessionId: msg.sessionId, tasks: [] });
        }
        break;
      }

      case 'get_shell_task_output': {
        try {
          const target = resolveClaudeTarget(findSession(msg.sessionId));
          const output = target ? await readShellTaskOutput({ ...target, taskId: msg.taskId }) : null;
          if (!output) {
            sendTo(ws, {
              type: 'shell_task_output',
              sessionId: msg.sessionId,
              taskId: msg.taskId,
              status: null,
              exitCode: null,
              text: '',
              truncated: false,
              size: 0,
              error: 'シェル出力を読み込めませんでした。',
            });
            break;
          }
          sendTo(ws, {
            type: 'shell_task_output',
            sessionId: msg.sessionId,
            taskId: output.taskId,
            status: output.status,
            exitCode: output.exitCode,
            killed: output.killed,
            text: output.text,
            truncated: output.truncated,
            size: output.size,
          });
        } catch (e) {
          console.error('get_shell_task_output failed:', e.message);
          sendTo(ws, {
            type: 'shell_task_output',
            sessionId: msg.sessionId,
            taskId: msg.taskId,
            status: null,
            exitCode: null,
            text: '',
            truncated: false,
            size: 0,
            error: `シェル出力を読み込めませんでした: ${e.message}`,
          });
        }
        break;
      }

      // 入力欄のスラッシュコマンド補完の候補。cwd はクライアントからは受け取らず、
      // セッションが持っているものだけを使う（任意パスを走査させないため）。
      // セッションが見つからなくてもユーザー側（~/.claude）の候補は返す。
      case 'list_slash_commands': {
        try {
          const session = findSession(msg.sessionId);
          const commands = await listSlashCommands({ cwd: session?.cwd });
          sendTo(ws, { type: 'slash_commands', sessionId: msg.sessionId, commands });
        } catch (e) {
          console.error('list_slash_commands failed:', e.message);
          sendTo(ws, { type: 'slash_commands', sessionId: msg.sessionId, commands: [] });
        }
        break;
      }

      // 入力欄の /diff で開く差分ドロワー。cwd と JSONL のパスはクライアントから受け取らず、
      // セッションから解決する（任意のディレクトリで git を走らせないため）
      //   scope: 'all' | 'session' … 作業ツリー、'commit' | 'turn' … ref（ハッシュ／ターン番号）の差分。
      //   ref を省くと最新（直近のコミット／最後に編集したターン）。応答には要求した ref（照合用）と
      //   実際に出した resolvedRef を返す
      case 'get_session_diff': {
        const scope = normalizeDiffScopeParam(msg.scope);
        const ref = normalizeDiffRef(scope, msg.ref);
        try {
          const { filePath, cwd } = await resolveDiffTarget(msg.sessionId);
          if (scope === 'commit' || scope === 'turn') {
            if (!filePath) throw new Error('セッションの記録（JSONL）がまだ見つかりません');
            if (msg.ref != null && ref == null) throw new Error('差分の指定が正しくありません');
            const sources = await listDiffSources({ filePath, cwd });
            let result;
            let resolvedRef;
            if (scope === 'commit') {
              const hit = ref == null ? sources.commits[0] : sources.commits.find((c) => c.hash === ref);
              if (ref != null && !hit) throw new Error('このセッションのコミットではありません');
              resolvedRef = hit?.hash ?? null;
              result = hit
                ? { ...(await readCommitDiff({ cwd, hash: hit.hash })), commit: hit }
                : { files: [], truncated: false, outside: 0 };
            } else {
              const hit = ref == null ? sources.turns[0] : sources.turns.find((t) => t.index === ref);
              if (ref != null && !hit) throw new Error('編集のあったターンではありません');
              resolvedRef = hit?.index ?? null;
              result = hit
                ? await readTurnDiff({ filePath, cwd, index: hit.index })
                : { files: [], truncated: false, outside: 0 };
            }
            sendTo(ws, { type: 'session_diff', sessionId: msg.sessionId, ...result, scope, ref, resolvedRef });
            break;
          }
          if (scope === 'session' && !filePath) throw new Error('セッションの記録（JSONL）がまだ見つかりません');
          const editedFiles = scope === 'session' ? await readSessionEditedFiles(filePath) : [];
          const result = await readSessionDiff({ cwd, scope, editedFiles });
          sendTo(ws, { type: 'session_diff', sessionId: msg.sessionId, ...result, ref: null, resolvedRef: null });
        } catch (e) {
          sendTo(ws, {
            type: 'session_diff',
            sessionId: msg.sessionId,
            scope,
            ref,
            resolvedRef: null,
            files: [],
            error: e.message,
          });
        }
        break;
      }

      // 差分ドロワーの「コミット」「ターン」で選べる候補
      case 'get_diff_sources': {
        try {
          const { filePath, cwd } = await resolveDiffTarget(msg.sessionId);
          if (!filePath) throw new Error('セッションの記録（JSONL）がまだ見つかりません');
          const sources = await listDiffSources({ filePath, cwd });
          sendTo(ws, { type: 'diff_sources', sessionId: msg.sessionId, ...sources });
        } catch (e) {
          sendTo(ws, {
            type: 'diff_sources',
            sessionId: msg.sessionId,
            commits: [],
            turns: [],
            recent: false,
            error: e.message,
          });
        }
        break;
      }

      case 'resume_restorable_tabs': {
        // claudeSessionIds を省けば再開待ちの全件
        resumePendingTabs(sanitizeSessionIds(msg.claudeSessionIds));
        break;
      }

      // 形式のずれの通知を閉じる。id を省けば全件（画面のサンプルは消さない）
      case 'dismiss_format_drift': {
        driftReporter
          .dismiss(typeof msg.id === 'string' ? msg.id : undefined)
          .catch((e) => console.error('Failed to dismiss format drift:', e.message));
        break;
      }

      case 'dismiss_restorable_tabs': {
        // claudeSessionIds を省けば全件を破棄
        const ids = new Set(sanitizeSessionIds(msg.claudeSessionIds));
        pendingTabs = ids.size ? pendingTabs.filter((t) => !ids.has(t.claudeSessionId)) : [];
        broadcastRestorableTabs();
        break;
      }

      case 'switch_session':
        break;
    }
  });

  ws.on('close', () => {
    console.log('WebSocket client disconnected');
  });
});

function broadcast(data) {
  const json = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(json);
    }
  }
}

// JSONL の走査結果とマージ済み PR の状態を再起動後も使い回す（開けなければメモリだけで動く）
const scanStore = openScanStore(join(DATA_DIR, 'scan-cache.db'));

// 会話の全文検索の索引。開けなくても検索以外は動かす
let searchIndex = null;
try {
  searchIndex = createSearchIndex(join(DATA_DIR, 'search.db'));
} catch (err) {
  console.error('[search-index] search.db を開けません（消せば作り直します）:', err?.message || err);
}

// 前回のタブを開き直してから接続を受ける（途中の session_list でクライアントのアクティブタブがずれないように）
restoreOpenTabs().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`Claude Bridge server listening on http://localhost:${PORT}`);
    // 活動パネル（草・カレンダー）の集計を裏で温める。起動は待たせず、失敗してもログだけ（要求時にまた走査する）
    setImmediate(() => {
      scanStore?.prune();
      const startedAt = Date.now();
      warmActivityCache()
        .then(({ fileCount, scannedFiles }) => {
          console.log(
            `[activity-heatmap] warmed ${scannedFiles}/${fileCount} files in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
          );
        })
        .catch((err) => console.error('[activity-heatmap] warm-up failed:', err?.message || err))
        .then(() => getAnalytics())
        .catch((err) => console.error('[analytics] warm-up failed:', err?.message || err))
        .then(() => searchIndex?.refresh())
        .catch((err) => console.error('[search-index] warm-up failed:', err?.message || err));
    });
  });
});
