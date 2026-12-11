import { watch, existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, basename, dirname } from 'path';
import {
  CLAUDE_PROJECTS_DIR,
  cwdToProjectDir,
  extractArtifactPublish,
  extractWebFetchResult,
  extractToolResultFlags,
  extractContextUsage,
  extractTextContent,
  extractThinkingText,
  hookErrorMessage,
  awaySummaryMessage,
  branchMessage,
  taskNotificationMessage,
  queuedAgentMessage,
  noteAgentLaunch,
  createTaskNotificationState,
  extractToolUses,
  humanMessageFields,
} from './jsonl-utils.js';

// 監視中の会話 ID（watching）とステータスファイルの会話 ID（fromStatus）から、付け替え先を返す。
// `/branch`・`/clear` は同じ claude プロセスのまま ID を切り替えるので、食い違ったらステータス側へ移す。
// どちらかが分からない（監視先が未解決・ステータスを読めなかった）なら何もしない（null）
export function nextWatchedSessionId(watching, fromStatus) {
  if (!watching || !fromStatus || watching === fromStatus) return null;
  return fromStatus;
}

export class JsonlWatcher {
  constructor() {
    // sessionId -> watcher state
    this.watchers = new Map();
  }

  // セッション開始時に呼ぶ
  // resumeSessionId / sessionId がある場合はそのファイルを直接監視
  // ない場合は cwd のプロジェクトディレクトリ内の最新ファイルを検出
  // projectDir は JSONL の置き場が cwd から作ったものとずれる（worktree）ときの上書き。呼び出し側で検証済みのものだけ渡す
  startWatching({
    bridgeSessionId,
    cwd,
    resumeSessionId,
    sessionId,
    attachExisting,
    fromStart,
    onMessage,
    projectDir: projectDirOverride,
  }) {
    const projectDir = projectDirOverride || cwdToProjectDir(cwd);
    const projectPath = join(CLAUDE_PROJECTS_DIR, projectDir);

    let targetFile = null;
    let linesRead = 0;

    // 明示されたセッションID（resume または解決済みの tmux ペイン）を最優先で対象にする。
    // 同一 cwd に複数ペインがある場合に最新ファイルへ吸い寄せられるのを防ぐ。
    const explicitId = resumeSessionId || sessionId;
    if (explicitId) {
      targetFile = join(projectPath, `${explicitId}.jsonl`);
      // 既存の行数をカウントしてスキップ（新規メッセージのみ配信）。
      // fromStart は「起動したばかりで既存行もまだ配っていない」とき（-w で監視先を移し直す場合）
      try {
        if (fromStart) throw new Error('fromStart');
        const existing = readFileSync(targetFile, 'utf-8');
        linesRead = existing.split('\n').filter((l) => l.trim()).length;
      } catch {
        // ファイルがまだない場合
      }
    } else if (attachExisting) {
      // sessionId が解決できなかった場合のフォールバック: 最新ファイルを特定
      targetFile = this._findLatestJsonl(projectPath);
      // 既存行はスキップし、新規メッセージのみ配信
      if (targetFile) {
        try {
          const existing = readFileSync(targetFile, 'utf-8');
          linesRead = existing.split('\n').filter((l) => l.trim()).length;
        } catch {
          // ignore
        }
      }
    }

    const state = {
      bridgeSessionId,
      cwd,
      projectDir,
      projectPath,
      targetFile,
      linesRead,
      attachExisting: !!attachExisting,
      onMessage,
      // enqueue 済みのタスク通知の本文（後から来る同じ本文の user レコードを捨てるため）
      pendingTasks: createTaskNotificationState(),
      // /branch の付け替え先では、元の会話から複製された（forkedFrom を持つ）レコードを配らない
      skipForked: false,
      fsWatcher: null,
      pollTimer: null,
    };

    this.watchers.set(bridgeSessionId, state);

    // ファイルが特定できていない場合はポーリングで検出
    if (!targetFile) {
      state.pollTimer = setInterval(() => {
        this._detectNewFile(state);
      }, 1000);
    }

    // ファイル監視を開始
    this._startFileWatch(state);
  }

  // bridgeSessionId が現在監視している JSONL から claudeSessionId / projectDir を返す。
  // ブラウザ再読込後にクライアントが履歴を再取得するために使う。
  // targetFile がまだ特定できていない場合は null。
  getSessionMeta(bridgeSessionId) {
    const state = this.watchers.get(bridgeSessionId);
    if (!state || !state.targetFile) return null;
    return {
      claudeSessionId: basename(state.targetFile, '.jsonl'),
      projectDir: state.projectDir || cwdToProjectDir(state.cwd),
    };
  }

  // 監視中の JSONL のパス（分岐元の読み取り用。クライアントには出さない）。未特定なら null
  getTargetFile(bridgeSessionId) {
    return this.watchers.get(bridgeSessionId)?.targetFile || null;
  }

  // 同じ claude プロセスのまま会話の ID が変わった（`/branch`・`/clear`）ときに、監視先を新しい JSONL へ移す。
  // 置き場は今の targetFile と同じディレクトリ（cwd から作り直すと worktree でずれるため）。
  // 新しいファイルは先頭から読み、元の会話から複製された行（forkedFrom 付き）だけを配らない
  // （行数で飛ばすと検知までに書かれた行を落とし、全部配ると会話が二重になる）。
  // ファイルがまだ無ければ出てくるまでポーリングで待つ。付け替えたら true。
  // onForked は複製された行（＝`/branch` の分岐。`/clear` の新しい会話には無い）を最初に読んだときに
  // 1 度だけ forkedFrom.sessionId（元の会話の ID）を渡して呼ぶ（ピンを分岐先へ写すため）
  switchSession(bridgeSessionId, newSessionId, { onForked } = {}) {
    const state = this.watchers.get(bridgeSessionId);
    if (!state || !state.targetFile) return false;
    if (typeof newSessionId !== 'string' || !/^[\w-]+$/.test(newSessionId)) return false;
    if (basename(state.targetFile, '.jsonl') === newSessionId) return false;

    if (state.fsWatcher) state.fsWatcher.close();
    state.fsWatcher = null;
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;

    state.targetFile = join(dirname(state.targetFile), `${newSessionId}.jsonl`);
    state.linesRead = 0;
    state.skipForked = true;
    state.onForked = typeof onForked === 'function' ? onForked : null;
    state.pendingTasks = createTaskNotificationState();

    if (existsSync(state.targetFile)) {
      this._startFileWatch(state);
      this._readNewLines(state);
    } else {
      state.pollTimer = setInterval(() => {
        this._detectNewFile(state);
      }, 1000);
    }
    return true;
  }

  // cwd からプロジェクトディレクトリと最新セッション ID を返す
  findSessionForCwd(cwd) {
    const projectDir = cwdToProjectDir(cwd);
    const projectPath = join(CLAUDE_PROJECTS_DIR, projectDir);
    const filePath = this._findLatestJsonl(projectPath);
    if (!filePath) return null;
    const sessionId = basename(filePath, '.jsonl');
    return { sessionId, projectDir };
  }

  // プロジェクトディレクトリ内の最新 JSONL ファイルパスを返す
  _findLatestJsonl(projectPath) {
    try {
      const files = readdirSync(projectPath)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({
          path: join(projectPath, f),
          mtime: statSync(join(projectPath, f)).mtime,
        }))
        .sort((a, b) => b.mtime - a.mtime);
      return files.length > 0 ? files[0].path : null;
    } catch {
      return null;
    }
  }

  // プロジェクトディレクトリ内の最新 JSONL を検出
  _detectNewFile(state) {
    // sessionId 指定で監視先のファイルが決まっていて、ファイルもプロジェクトディレクトリもまだ無かった場合。
    // 「最新ファイル」探しに回すと見つけたファイルが targetFile と同じで素通りし、永久に読まない
    // （claude -w の新規 worktree は最初の書き込みまで projectDir が無い）
    if (state.targetFile) {
      if (!existsSync(state.targetFile)) return;
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      this._startFileWatch(state);
      this._readNewLines(state);
      return;
    }
    const newestPath = this._findLatestJsonl(state.projectPath);
    if (!newestPath || state.targetFile === newestPath) return;

    try {
      // 新規セッション検出時は直近10秒以内のファイルのみ対象
      if (!state.attachExisting) {
        const mtime = statSync(newestPath).mtime;
        if (Date.now() - mtime.getTime() >= 10000) return;
      }

      state.targetFile = newestPath;
      state.linesRead = 0;
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      this._startFileWatch(state);
      this._readNewLines(state);
    } catch {
      // ディレクトリがまだない等
    }
  }

  _startFileWatch(state) {
    if (state.fsWatcher) {
      state.fsWatcher.close();
    }

    const pathToWatch = state.targetFile || state.projectPath;

    try {
      state.fsWatcher = watch(pathToWatch, { persistent: false }, () => {
        // ファイルが未特定ならまず検出
        if (!state.targetFile) {
          this._detectNewFile(state);
        } else {
          this._readNewLines(state);
        }
      });
    } catch {
      // 監視対象がまだ存在しない場合、ディレクトリを監視
      try {
        state.fsWatcher = watch(state.projectPath, { persistent: false }, () => {
          if (!state.targetFile) {
            this._detectNewFile(state);
          } else {
            this._readNewLines(state);
          }
        });
      } catch {
        // プロジェクトディレクトリ自体がない場合はポーリングで待つ
        if (!state.pollTimer) {
          state.pollTimer = setInterval(() => {
            this._detectNewFile(state);
          }, 2000);
        }
      }
    }
  }

  _readNewLines(state) {
    if (!state.targetFile) return;

    let content;
    try {
      content = readFileSync(state.targetFile, 'utf-8');
    } catch {
      return;
    }

    const lines = content.split('\n').filter((l) => l.trim());
    const newLines = lines.slice(state.linesRead);
    state.linesRead = lines.length;

    for (const line of newLines) {
      try {
        const record = JSON.parse(line);
        noteAgentLaunch(record, state.pendingTasks);
        // /branch の付け替え先の先頭に複製された元の会話は、チャットに既にあるので配らない
        if (state.skipForked && record.forkedFrom) {
          if (state.onForked) {
            const notify = state.onForked;
            state.onForked = null;
            notify(record.forkedFrom.sessionId ?? null);
          }
          continue;
        }
        if (record.type === 'user') {
          const text = extractTextContent(record.message);
          const task =
            (text ? taskNotificationMessage(record, text, state.pendingTasks) : null) ||
            queuedAgentMessage(record, text, state.pendingTasks);
          if (task) {
            if (task.message)
              state.onMessage({ type: 'chat_message', bridgeSessionId: state.bridgeSessionId, ...task.message });
          } else if (text) {
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'human',
              ...humanMessageFields(record, text),
              // JSONL の uuid を安定アンカー（ピン/レビューの位置）として伝播する
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
          // Artifact の publish は tool_result だけの user レコードなので、
          // テキスト抽出とは独立に見る（本文が無くても公開リンクは出したい）
          const artifact = extractArtifactPublish(record);
          if (artifact) {
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'artifact',
              content: artifact.title,
              url: artifact.url,
              title: artifact.title,
              path: artifact.path,
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
          // ツールの失敗・新規作成。チャットのツール行に印を付けるのに使う（それ自体は描かない）
          const toolResults = extractToolResultFlags(record);
          if (toolResults.length > 0) {
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'toolresult',
              content: '',
              results: toolResults,
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
          // WebFetch の結果。LinkDrawer が URL に読んだページの見出しを添えるのに使う（チャットには描かない）
          const webFetch = extractWebFetchResult(record);
          if (webFetch) {
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'webfetch',
              content: webFetch.title || webFetch.url,
              url: webFetch.url,
              title: webFetch.title,
              code: webFetch.code,
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
        } else if (record.type === 'attachment') {
          const hookError = hookErrorMessage(record);
          if (hookError)
            state.onMessage({ type: 'chat_message', bridgeSessionId: state.bridgeSessionId, ...hookError });
        } else if (record.type === 'system') {
          const note = awaySummaryMessage(record) || branchMessage(record);
          if (note) state.onMessage({ type: 'chat_message', bridgeSessionId: state.bridgeSessionId, ...note });
        } else if (record.type === 'queue-operation' && record.operation === 'enqueue' && record.content) {
          const task =
            taskNotificationMessage(record, record.content, state.pendingTasks, { queued: true }) ||
            queuedAgentMessage(record, record.content, state.pendingTasks, { queued: true });
          if (task) {
            if (task.message)
              state.onMessage({ type: 'chat_message', bridgeSessionId: state.bridgeSessionId, ...task.message });
          } else {
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'human',
              content: record.content,
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
        } else if (record.type === 'assistant') {
          // 途中経過（thinking の中身）。チャットでは本文と分けて薄い 1 行で出す
          const thinking = extractThinkingText(record.message);
          if (thinking) {
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'thinking',
              content: thinking,
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
          const text = extractTextContent(record.message);
          const toolUses = extractToolUses(record.message);
          if (text || toolUses.length > 0) {
            // コンテキスト使用量は usage のある assistant にだけ付ける（クライアントが末尾から探す）
            const contextUsage = extractContextUsage(record);
            state.onMessage({
              type: 'chat_message',
              bridgeSessionId: state.bridgeSessionId,
              role: 'assistant',
              content: text,
              toolUses: toolUses.length > 0 ? toolUses : undefined,
              contextUsage: contextUsage || undefined,
              uuid: record.uuid,
              timestamp: record.timestamp || '',
            });
          }
        }
      } catch {
        // パース失敗はスキップ
      }
    }
  }

  stopWatching(bridgeSessionId) {
    const state = this.watchers.get(bridgeSessionId);
    if (state) {
      if (state.fsWatcher) state.fsWatcher.close();
      if (state.pollTimer) clearInterval(state.pollTimer);
      this.watchers.delete(bridgeSessionId);
    }
  }

  stopAll() {
    for (const [id] of this.watchers) {
      this.stopWatching(id);
    }
  }
}
