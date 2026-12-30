import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkAlert } from 'remark-github-blockquote-alert';
import { remarkFileLineRefs } from '../utils/remarkFileLineRefs.js';
import { remarkSessionIds } from '../utils/remarkSessionIds.js';
import { parseSessionIdCode } from '../utils/sessionIdRef.js';
import { rehypeMarkBlockCode } from '../utils/rehypeMarkBlockCode.js';
import { parseFileLineRef } from '../utils/fileLineRef.js';
import { DiffJumpContext } from './DiffJumpContext.js';
import { PREVIEWABLE_EXTS, getExt } from '../utils/previewExts.js';
import { useStickToBottom } from '../hooks/useStickToBottom.js';
import { useNumberPick } from '../hooks/useNumberPick.js';
import { halfScreenJump } from '../utils/pickJump.js';
import { halfPageScrollKey } from '../utils/keys.js';
import { isBlockingDrawerOpen } from '../utils/drawers.js';
import { collectArtifacts } from '../utils/artifacts.js';
import { LEAF_BLOCKS, blockForLine, collectSourceBlocks } from '../utils/sourceBlocks.js';
import { rehypeSourceLine } from '../utils/rehypeSourceLine.js';
import FilePreview from './FilePreview.jsx';
import SessionIdCopy from './SessionIdCopy.jsx';
import SessionIdLink from './SessionIdLink.jsx';
import CodeBlock from './CodeBlock.jsx';
import ArtifactStrip from './ArtifactStrip.jsx';
import { humanSenderLabel } from '../utils/messageSender.js';
import { pinnedUuidSet } from '../utils/pins.js';
import { dragTo } from '../utils/dragPosition.js';
import {
  TbActivity,
  TbArrowsMinimize,
  TbBell,
  TbBolt,
  TbChecklist,
  TbChevronDown,
  TbChevronRight,
  TbFile,
  TbFilePlus,
  TbGitFork,
  TbGripHorizontal,
  TbHistory,
  TbLink,
  TbPencil,
  TbPin,
  TbPinFilled,
  TbRobot,
  TbSearch,
  TbSparkles,
  TbTerminal2,
  TbTool,
  TbUser,
  TbWorld,
} from 'react-icons/tb';
import {
  buildToolResultIndex,
  groupChatItems,
  isToolOnlyMessage,
  parseToolFlagsKey,
  splitFilePath,
  summarizeToolRun,
  toolDescription,
  toolDiffStats,
  toolFilePath,
  toolFlagsKey,
  hookErrorText,
} from '../utils/toolLines.js';
import { taskDetailText, taskKindOf, taskMetaText, taskStatusLabel } from '../utils/taskNotifications.js';
import './ChatView.css';

const COLLAPSE_THRESHOLD = 600; // 文字数がこれを超えたら折りたたみ
// 本文を既定で畳んで隠す送り手（server/jsonl-utils.js の injectedSenderOf() の kind）
const HIDDEN_BODY_SENDERS = new Set(['skill', 'subagent', 'peer', 'compact']);

// ツールの種類はアイコンの形で表す（文字バッジは使わない）。名前は title で出す
const TOOL_ICONS = {
  Bash: TbTerminal2,
  Read: TbFile,
  Write: TbFilePlus,
  Edit: TbPencil,
  MultiEdit: TbPencil,
  NotebookEdit: TbPencil,
  Grep: TbSearch,
  Glob: TbSearch,
  Agent: TbRobot,
  Task: TbRobot,
  WebFetch: TbWorld,
  WebSearch: TbWorld,
  Artifact: TbLink,
  TodoWrite: TbChecklist,
};

// 差分行数（+12 −3）。新規ファイルは「新規」ラベル＋追加行数
function DiffStats({ stats }) {
  if (!stats) return null;
  return (
    <span className="tool-line-stats">
      {stats.created && <span className="tool-line-new">新規</span>}
      {stats.added > 0 && <span className="tool-line-add">+{stats.added}</span>}
      {stats.removed > 0 && <span className="tool-line-del">−{stats.removed}</span>}
    </span>
  );
}

// ツール呼び出し 1 回 = 1 行。ファイルを扱うものは行のクリックでプレビュー、それ以外は中身の開閉。
// 失敗は赤、ファイル編集は差分行数で目立たせ、それ以外は薄い 1 行に留める
function ToolLine({ tool, flags, sessionCwd, onOpenPreview, onOpenFileReview }) {
  const [expanded, setExpanded] = useState(false);
  const Icon = TOOL_ICONS[tool.name] || TbTool;
  const filePath = toolFilePath(tool);
  const failed = !!flags?.error;
  const stats = toolDiffStats(tool, flags);
  const { dir, name } = splitFilePath(filePath, sessionCwd);
  const canPreview = !!filePath && !!onOpenPreview;

  const handleRowClick = () => {
    if (canPreview) onOpenPreview(filePath);
    else setExpanded((v) => !v);
  };

  return (
    <div
      className={`tool-line${filePath ? ' file' : ''}${tool.name === 'Read' ? ' read' : ''}${failed ? ' failed' : ''}`}
    >
      <div
        className="tool-line-row"
        role="button"
        tabIndex={0}
        onClick={handleRowClick}
        onKeyDown={(e) => {
          // 中のボタン（差分・レビュー）で押したキーまで行の操作にしない
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleRowClick();
          }
        }}
        title={filePath || tool.summary || tool.name}
      >
        <Icon className="tool-line-icon" aria-label={tool.name} />
        {filePath ? (
          <span className="tool-line-path">
            {dir && <span className="tool-line-dir">{dir}</span>}
            {/* .file-link は p キー（ピック中のファイルを開く）の目印 */}
            <span
              className="file-link tool-line-name"
              onClick={(e) => {
                e.stopPropagation();
                if (canPreview) onOpenPreview(filePath);
              }}
            >
              {name}
            </span>
          </span>
        ) : (
          <span className="tool-line-desc">
            {TOOL_ICONS[tool.name] ? '' : <span className="tool-line-tool">{tool.name}</span>}
            {toolDescription(tool)}
          </span>
        )}
        {/* 差分の行数（新規ラベル＋追加行数）はファイル名のすぐ後ろ。ホバー中は右端の操作と入れ替える */}
        <DiffStats stats={stats} />
        {failed && <span className="tool-line-failed">失敗</span>}
        {flags?.hookError && (
          <span className="tool-line-failed tool-line-hook-failed" title={hookErrorText(flags.hookError)}>
            フック失敗
          </span>
        )}
        <span className="tool-line-hover" onClick={(e) => e.stopPropagation()}>
          {filePath && onOpenFileReview && (
            <button className="tool-line-action" onClick={() => onOpenFileReview(filePath)}>
              レビュー
            </button>
          )}
          {(canPreview || !filePath) && (
            <TbChevronRight className={`tool-line-caret${!filePath && expanded ? ' open' : ''}`} aria-hidden="true" />
          )}
        </span>
      </div>
      {expanded && (
        <div className="tool-use-detail">
          <pre className="tool-detail-pre">{formatToolInput(tool.name, tool.input)}</pre>
        </div>
      )}
    </div>
  );
}

// タスク通知（バックグラウンドのサブエージェント・シェル・Monitor の完了やイベント）の 1 件。
// ツール行と同じ作法の 1 行で、失敗だけ赤くする。クリックでサブエージェントは会話、シェルは出力のドロワーを開き
// （TaskNoticeContext で App のハンドラを受ける。SubagentDrawer の中など、無いところでは開かない）、
// それ以外（Monitor のイベント本文など）は詳細をその場で開く
const TASK_ICONS = { agent: TbRobot, shell: TbTerminal2, monitor: TbActivity, other: TbBell };
const TaskNoticeContext = createContext(null);
function TaskNotice({ task }) {
  const [expanded, setExpanded] = useState(false);
  const onOpenTaskNotice = useContext(TaskNoticeContext);
  const kind = taskKindOf(task);
  const Icon = TASK_ICONS[kind];
  const statusLabel = taskStatusLabel(task.status);
  const meta = taskMetaText(task);
  const detail = taskDetailText(task);
  const failed = task.status === 'failed';
  const canOpen = !!onOpenTaskNotice && !!task.taskId && (kind === 'agent' || kind === 'shell');
  const activate = canOpen ? () => onOpenTaskNotice(kind, task) : detail ? () => setExpanded((v) => !v) : null;
  const openLabel = kind === 'agent' ? 'サブエージェントの会話を開く' : 'シェルの出力を開く';
  return (
    <div className={`tool-line task-notice${failed ? ' failed' : ''}`}>
      <div
        className="tool-line-row"
        role={activate ? 'button' : undefined}
        tabIndex={activate ? 0 : undefined}
        onClick={activate || undefined}
        onKeyDown={
          activate
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  activate();
                }
              }
            : undefined
        }
        title={[task.summary, task.taskId && `task-id: ${task.taskId}`, canOpen && `クリックで${openLabel}`]
          .filter(Boolean)
          .join('\n')}
      >
        <Icon className="tool-line-icon" aria-label={kind} />
        <span className="tool-line-desc">{task.summary || task.taskId || 'タスク通知'}</span>
        {statusLabel && <span className={failed ? 'tool-line-failed' : 'task-notice-status'}>{statusLabel}</span>}
        {meta && <span className="task-notice-meta">{meta}</span>}
        {activate && (
          <span className="tool-line-hover">
            <TbChevronRight className={`tool-line-caret${!canOpen && expanded ? ' open' : ''}`} aria-hidden="true" />
          </span>
        )}
      </div>
      {!canOpen && expanded && detail && (
        <div className="tool-use-detail">
          <pre className="tool-detail-pre">{detail}</pre>
        </div>
      )}
    </div>
  );
}

// 連続するツール呼び出しの束。畳んだ見出しにも件数・失敗件数・差分の合計を出し、
// 目立たせるべきもの（失敗・編集）が畳んだ中に隠れないようにする。
// data-tool-uuids は Refs の「会話へ」などで、束の中のメッセージへ飛ぶときの目印
function ToolGroup({ messages, resultIndex, sessionCwd, onOpenPreview, onOpenFileReview }) {
  const [open, setOpen] = useState(false);
  const tools = messages.flatMap((m) => m.toolUses);
  const summary = summarizeToolRun(tools, resultIndex);
  const history = messages.every((m) => m.isHistory);
  return (
    <div
      className={`tool-group${open ? ' open' : ''}${summary.failed ? ' has-failed' : ''}${history ? ' history' : ''}`}
      data-tool-uuids={messages
        .map((m) => m.uuid)
        .filter(Boolean)
        .join(' ')}
    >
      <button className="tool-group-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <TbChevronRight className={`tool-line-caret${open ? ' open' : ''}`} aria-hidden="true" />
        <span>ツール {summary.count}件</span>
        {summary.failed > 0 && <span className="tool-line-failed">{summary.failed}件失敗</span>}
        {summary.hookFailed > 0 && (
          <span className="tool-line-failed tool-line-hook-failed">フック {summary.hookFailed}件失敗</span>
        )}
        {(summary.added > 0 || summary.removed > 0) && (
          <DiffStats stats={{ added: summary.added, removed: summary.removed, created: false }} />
        )}
      </button>
      {open && (
        <div className="tool-uses">
          {messages.flatMap((m) =>
            m.toolUses.map((tool) => (
              <ToolLine
                key={tool.id}
                tool={tool}
                flags={resultIndex.get(tool.id)}
                sessionCwd={sessionCwd}
                onOpenPreview={onOpenPreview}
                onOpenFileReview={onOpenFileReview}
              />
            )),
          )}
        </div>
      )}
    </div>
  );
}

function formatToolInput(name, input) {
  if (!input) return '';
  switch (name) {
    case 'Bash':
      return input.command || '';
    case 'Edit':
      return input.file_path || '';
    case 'Write':
      return `${input.file_path || ''}\n${(input.content || '').slice(0, 500)}${(input.content || '').length > 500 ? '\n...' : ''}`;
    case 'Read':
      return input.file_path || '';
    case 'Grep':
    case 'Glob':
      return `pattern: ${input.pattern || ''}${input.path ? `\npath: ${input.path}` : ''}`;
    default:
      return JSON.stringify(input, null, 2).slice(0, 500);
  }
}

function isFileUrl(href) {
  return href && (href.startsWith('file://') || href.startsWith('file:///'));
}

// プレビュー可能な拡張子を持つか判定（拡張子定義は previewExts.js に集約）
function hasPreviewableExt(text) {
  return PREVIEWABLE_EXTS.includes(getExt(text));
}

// ファイルパスを解決（相対パスは cwd を使って絶対パスに）
function resolveFilePath(text, cwd) {
  if (!text) return null;
  if (text.startsWith('/')) {
    return hasPreviewableExt(text) ? text : null;
  }
  // 相対パス: cwd があれば結合
  if (cwd && hasPreviewableExt(text)) {
    // ./ を除去
    const cleaned = text.startsWith('./') ? text.slice(2) : text;
    return `${cwd.replace(/\/$/, '')}/${cleaned}`;
  }
  return null;
}

// Markdown に渡す前に file:// URL をリンク形式に変換
// バッククォート内は除外、プレーンテキストの file:// のみ対象
function preprocessFileUrls(text) {
  // コードブロック・インラインコードの外にある file:// URL をリンクに変換
  const codeBlockPattern = /(```[\s\S]*?```|`[^`]+`)/g;
  const parts = text.split(codeBlockPattern);
  return parts
    .map((part) => {
      // コードブロック/インラインコード部分はそのまま
      if (part.startsWith('```') || part.startsWith('`')) return part;
      // file:// URL をMarkdownリンクに変換
      return part.replace(/(file:\/\/[^\s<>"')\]`]+)/g, (url) => `[${url}](${url})`);
    })
    .join('');
}

// react-markdown に渡すものは全部モジュール定数にする。
// components / remarkPlugins を毎レンダー作り直すと、React には「別のコンポーネント型」に見えて
// 本文中の code / a 要素が全部アンマウント→再マウントされる（FilePreview が存在確認からやり直して
// チップ⇄プレーン表示がチラつく）。ハンドラは要素の型に混ぜず context で渡す。
const MarkdownHandlersContext = createContext({ sessionCwd: null, onOpenPreview: null, onOpenFileReview: null });
// remarkFileLineRefs は地の文の `path:行` をインラインコードに切り出す（gfm の自動リンクより後に置く。リンクは触らない）
// remarkSessionIds は session ID を同じように切り出す
const REMARK_PLUGINS = [remarkGfm, remarkAlert, remarkFileLineRefs, remarkSessionIds];
// 行ピック（#N.M）で「表示中のどのブロックがソースの何行目か」を引けるようにする
// rehypeMarkBlockCode は言語の無いコードブロックをインラインコードと見分けるための印（中身をピルにしない）
const REHYPE_PLUGINS = [rehypeSourceLine, rehypeMarkBlockCode];
const identityUrl = (url) => url;

// react-markdown は hast の node も props で渡してくるので DOM に漏らさないよう抜く
// eslint-disable-next-line no-unused-vars
function MdCode({ className, children, node, ...props }) {
  const { sessionCwd, onOpenPreview, onOpenFileReview } = useContext(MarkdownHandlersContext);
  const onOpenDiffAt = useContext(DiffJumpContext);
  const { 'data-block': block, ...domProps } = props;
  // 言語の無いコードブロックは従来どおりの見た目で、中身をピルにしない
  if (!className && block) {
    return (
      <code className="inline-code" {...domProps}>
        {children}
      </code>
    );
  }
  const isInline = !className;
  if (isInline) {
    const text = String(children).trim();
    // session ID（インラインコード、または地の文から remarkSessionIds が切り出したもの）。クリックで tmux で開く
    const sessionId = parseSessionIdCode(text);
    if (sessionId) {
      const { 'data-session-id': bareId, ...rest } = domProps;
      const link = <SessionIdLink id={sessionId}>{text}</SessionIdLink>;
      if (bareId) return link;
      return (
        <code className="inline-code" {...rest}>
          {link}
        </code>
      );
    }
    // `path:行`（インラインコード、または地の文から remarkFileLineRefs が切り出したもの = data-bare）。
    // 行の接尾辞を外してパスを解決し、行（範囲）を持たせたピルにする。クリックで差分のその行へ
    const bare = props['data-bare'] === 'true';
    const ref = parseFileLineRef(text);
    const refPath = ref ? resolveFilePath(ref.path, sessionCwd) : null;
    if (refPath) {
      return (
        <FilePreview
          href={`file://${refPath}`}
          cwd={sessionCwd}
          line={ref.line}
          endLine={ref.endLine}
          bare={bare}
          raw={text}
          onOpenPreview={onOpenPreview}
          onOpenFileReview={onOpenFileReview}
          onOpenDiffAt={onOpenDiffAt}
        />
      );
    }
    // 地の文から切り出したが解決できない（プレビューできない拡張子・cwd が分からない相対パス）ものは素の文字に戻す
    if (bare) return <>{text}</>;
    // インラインコード内の file:// URL を FilePreview に変換
    if (isFileUrl(text)) {
      return (
        <FilePreview href={text} cwd={sessionCwd} onOpenPreview={onOpenPreview} onOpenFileReview={onOpenFileReview} />
      );
    }
    // ファイルパスを FilePreview に変換（絶対パス or CWD+相対パス）
    const resolved = resolveFilePath(text, sessionCwd);
    if (resolved) {
      return (
        <FilePreview
          href={`file://${resolved}`}
          cwd={sessionCwd}
          onOpenPreview={onOpenPreview}
          onOpenFileReview={onOpenFileReview}
        />
      );
    }
    const { 'data-bare': _bare, ...rest } = props;
    return (
      <code className="inline-code" {...rest}>
        {children}
      </code>
    );
  }
  return <CodeBlock className={className}>{children}</CodeBlock>;
}

// eslint-disable-next-line no-unused-vars
function MdAnchor({ href, children, node, ...props }) {
  const { sessionCwd, onOpenPreview, onOpenFileReview } = useContext(MarkdownHandlersContext);
  if (isFileUrl(href)) {
    return (
      <FilePreview href={href} cwd={sessionCwd} onOpenPreview={onOpenPreview} onOpenFileReview={onOpenFileReview} />
    );
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
      {children}
    </a>
  );
}

const MARKDOWN_COMPONENTS = { code: MdCode, a: MdAnchor };

export function MarkdownContent({ content, sessionCwd, onOpenPreview, onOpenFileReview }) {
  const processed = useMemo(() => preprocessFileUrls(content), [content]);
  const handlers = useMemo(
    () => ({ sessionCwd, onOpenPreview, onOpenFileReview }),
    [sessionCwd, onOpenPreview, onOpenFileReview],
  );

  return (
    <MarkdownHandlersContext.Provider value={handlers}>
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={identityUrl}
        components={MARKDOWN_COMPONENTS}
      >
        {processed}
      </Markdown>
    </MarkdownHandlersContext.Provider>
  );
}

// サブエージェントのトランスクリプト（SubagentDrawer）からも使うので export する。
// その場合は操作ハンドラが渡らない（閲覧専用の表示）。
// 5 秒ごとのポーリング（subagent_tasks 等）で App が再描画されても本文を作り直さないよう memo する。
// 親から渡す props は App 側で useCallback / state の参照を保っている前提
export const ChatMessage = memo(function ChatMessage({
  agentName = 'Claude',
  message,
  sessionCwd,
  onAddAnchoredReview,
  onOpenPreview,
  onPreviewMarkdown,
  onOpenFileReview,
  pickNumber,
  pickTarget,
  pickLine,
  expandCmd,
  pinned,
  onTogglePin,
  toolFlags,
}) {
  // 長い本文も最初から全文で出す（畳むのはホバーの「折りたたむ」か ← で手動）。
  // スキルの展開（SKILL.md の本文）とサブエージェント・他エージェントとのやり取りは人宛てではないので既定で畳む
  const [expanded, setExpanded] = useState(() => !HIDDEN_BODY_SENDERS.has(message.sender?.kind));
  // 範囲選択時に出すアクションメニュー（レビューに追加）
  const [selMenu, setSelMenu] = useState(null);
  // 選択後に本文（指摘）を書くノート入力ポップオーバー { quote, top, left, text }
  const [noteDraft, setNoteDraft] = useState(null);
  const noteRef = useRef(null);
  // 行ピックの 2 段目（#N.M）で出す、本文左のソース行番号バッジ [{line, top}]
  const bodyRef = useRef(null);
  const [lineBadges, setLineBadges] = useState([]);
  // pickLine が undefined なら行モードではない（null は「行モードだが行が未確定」）
  const lineMode = pickLine !== undefined;

  // ピック中の →← で全文表示／折りたたみを切り替える。同じ値を続けて送れるよう nonce で発火する
  useEffect(() => {
    if (!expandCmd) return;
    setExpanded(expandCmd.expanded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandCmd?.nonce]);

  // 行モードのあいだ、末端ブロックごとに行番号バッジの位置を測る。
  // 同じ行に複数のブロックがあれば DOM 順で後ろ（＝より深い方）を採る
  useEffect(() => {
    if (!lineMode) {
      setLineBadges((prev) => (prev.length ? [] : prev));
      return;
    }
    const body = bodyRef.current;
    if (!body) return;
    const bodyTop = body.getBoundingClientRect().top;
    const byLine = new Map();
    for (const { el, line } of collectSourceBlocks(body)) {
      if (LEAF_BLOCKS.has(el.tagName)) byLine.set(line, el);
    }
    setLineBadges([...byLine.entries()].map(([line, el]) => ({ line, top: el.getBoundingClientRect().top - bodyTop })));
  }, [lineMode, expanded, message.content]);

  // 打鍵中の行に対応するブロックを強調して画面内に寄せる。クラスは cleanup で外す
  useEffect(() => {
    if (!lineMode || pickLine == null) return;
    const body = bodyRef.current;
    if (!body) return;
    const el = blockForLine(collectSourceBlocks(body), pickLine);
    if (!el) return;
    el.classList.add('msg-line-target');
    el.scrollIntoView({ block: 'nearest' });
    return () => el.classList.remove('msg-line-target');
  }, [lineMode, pickLine, message.content]);

  // ノート入力欄は選択箇所の上に出すので、上端近くを選ぶと見出し（掴む所）が画面外に出る。開いた直後に画面内へ寄せる
  const noteOpen = noteDraft != null;
  useLayoutEffect(() => {
    const el = noteRef.current;
    if (!noteOpen || !el) return;
    const r = el.getBoundingClientRect();
    const { x, y } = dragTo(r, 0, 0, { width: window.innerWidth, height: window.innerHeight });
    if (x === r.left && y === r.top) return;
    setNoteDraft((d) => (d ? { ...d, left: d.left + (x - r.left), top: d.top + (y - r.top) } : d));
  }, [noteOpen]);

  // メニュー表示中は外側クリック・スクロールで閉じる
  useEffect(() => {
    if (!selMenu) return;
    const onDocMouseDown = (e) => {
      if (e.target.closest?.('.selection-menu')) return;
      setSelMenu(null);
    };
    const onScroll = () => setSelMenu(null);
    // 開いた直後の mouseup で即閉じないよう次サイクルで登録
    const id = setTimeout(() => {
      document.addEventListener('mousedown', onDocMouseDown);
      window.addEventListener('scroll', onScroll, true);
    }, 0);
    return () => {
      clearTimeout(id);
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [selMenu]);

  const isHuman = message.role === 'human';
  // 人が打っていない human（サブエージェントの報告・タスク通知など）は「You」と見出しを分ける
  const senderLabel = isHuman ? humanSenderLabel(message.sender) : null;
  const isSystem = message.role === 'system';
  const isHistory = message.isHistory;

  if (isSystem) {
    return (
      <div className="chat-message system">
        <div className="chat-message-body">
          <p>{message.content}</p>
        </div>
      </div>
    );
  }

  // WebFetch の結果はリンク一覧（LinkList）のタイトル用。チャットには WebFetch の tool_use が
  // すでに出ているので二重に描かない。toolresult（ツールの失敗・新規作成の印）もツール行に反映するだけ
  if (message.role === 'webfetch' || message.role === 'toolresult') return null;

  // Artifact の publish（claude.ai の共有ページ）。本文は無いのでリンクだけ出す
  if (message.role === 'artifact') {
    return (
      <div
        className={`chat-message artifact ${isHistory ? 'history' : ''}`}
        data-message-uuid={message.uuid || undefined}
      >
        <TbLink className="artifact-message-icon" aria-hidden="true" />
        <span className="artifact-message-label">Artifact を公開</span>
        <a
          className="artifact-message-link"
          href={message.url}
          target="_blank"
          rel="noopener noreferrer"
          title={message.path || message.url}
        >
          {message.title || message.content || message.url}
        </a>
        <span className="chat-time">{new Date(message.timestamp).toLocaleTimeString('ja-JP')}</span>
      </div>
    );
  }
  // タスク通知。人の発言ではないので吹き出しにせず、通知ごとに 1 行で出す
  if (message.role === 'task') {
    return (
      <div className={`chat-message task ${isHistory ? 'history' : ''}`} data-message-uuid={message.uuid || undefined}>
        {(message.tasks || []).map((task, i) => (
          <TaskNotice key={`${task.taskId}-${i}`} task={task} />
        ))}
      </div>
    );
  }

  // ツールに紐づかないフック（Stop 等）の失敗。ツール行と同じ作法の 1 行で、失敗の印を付ける
  if (message.role === 'hookerror') {
    const hook = message.hook || {};
    return (
      <div
        className={`chat-message hook-error ${isHistory ? 'history' : ''}`}
        data-message-uuid={message.uuid || undefined}
      >
        <div className="tool-line failed">
          <div className="tool-line-row" title={hookErrorText(hook)}>
            <TbBolt className="tool-line-icon" aria-label="フック" />
            <span className="tool-line-desc">
              <span className="tool-line-tool">{hook.name || 'hook'}</span>
              {hook.detail || hook.command}
            </span>
            <span className="tool-line-failed">フック失敗</span>
          </div>
        </div>
      </div>
    );
  }

  // Claude の途中経過（thinking の中身。TUI では「· summary」付きの薄い文字）。本文ではないので見出しを付けず薄く出す
  if (message.role === 'thinking') {
    return (
      <div
        className={`chat-message thinking ${isHistory ? 'history' : ''}`}
        data-message-uuid={message.uuid || undefined}
      >
        <TbSparkles className="artifact-message-icon" aria-hidden="true" />
        <span className="thinking-message-text">{message.content}</span>
        <span className="chat-time">{new Date(message.timestamp).toLocaleTimeString('ja-JP')}</span>
      </div>
    );
  }

  // 離席から戻ったときに Claude Code が書く要約（TUI の「※ recap: …」）。本文ではないので途中経過と同じく薄い 1 行
  if (message.role === 'recap') {
    return (
      <div
        className={`chat-message thinking recap ${isHistory ? 'history' : ''}`}
        data-message-uuid={message.uuid || undefined}
        title="離席から戻ったときに Claude Code が書いた要約（recap）"
      >
        <TbHistory className="artifact-message-icon" aria-hidden="true" />
        <span className="thinking-message-text">
          <span className="recap-label">recap</span>
          {message.content}
        </span>
        <span className="chat-time">{new Date(message.timestamp).toLocaleTimeString('ja-JP')}</span>
      </div>
    );
  }

  // `/branch` で会話を分岐した印。以降はこのタブが分岐先の会話を映す（元の会話は元の JSONL に残る）。
  // ブラウザから元へ戻る手段は無い（/resume はモーダル）ので、戻り方は title に回す
  if (message.role === 'branch') {
    const from = message.fromSessionId;
    return (
      <div
        className={`chat-message thinking branch ${isHistory ? 'history' : ''}`}
        data-message-uuid={message.uuid || undefined}
        title={
          from
            ? `ここで会話を分岐した。元の会話には端末で claude -r ${from} を実行すると戻れる`
            : 'ここで会話を分岐した'
        }
      >
        <TbGitFork className="artifact-message-icon" aria-hidden="true" />
        <span className="thinking-message-text">
          <span className="recap-label">分岐</span>
          {from ? '元のセッション' : '新しいセッションで続ける'}
          {from && <SessionIdCopy id={from} className="branch-from-id" />}
        </span>
        <span className="chat-time">{new Date(message.timestamp).toLocaleTimeString('ja-JP')}</span>
      </div>
    );
  }

  // 古いツール結果の要約（Claude Code が差し込む注記）。人の発言ではないので吹き出しにせず 1 行で出す
  if (isHuman && message.sender?.kind === 'summary') {
    const tools = message.sender.tools || [];
    return (
      <div
        className={`chat-message context-summary ${isHistory ? 'history' : ''}`}
        data-message-uuid={message.uuid || undefined}
        title="Claude Code が古いツール結果を要約に置き換えた（コンテキストを空けるため）。ここに並ぶのは要約前に使っていたツール"
      >
        <TbArrowsMinimize className="artifact-message-icon" aria-hidden="true" />
        <span className="artifact-message-label">ツール結果を要約</span>
        {tools.length > 0 && <span className="context-summary-tools">{tools.join(', ')}</span>}
        <span className="chat-time">{new Date(message.timestamp).toLocaleTimeString('ja-JP')}</span>
      </div>
    );
  }
  // スキルの展開・エージェント間のやり取りは長さに関わらず畳める対象にし、畳んでいる間は本文を隠す（既定で畳むのは useState の初期値）
  const senderKind = message.sender?.kind;
  const isHiddenBody = HIDDEN_BODY_SENDERS.has(senderKind);
  const isLong = isHiddenBody || (message.content || '').length > COLLAPSE_THRESHOLD;
  // ツールの失敗・新規作成の印（memo を崩さないよう文字列で受け取って、ここで引ける形に戻す）
  const toolFlagMap = parseToolFlagsKey(toolFlags);
  // 行を指しているあいだは折りたたまない（隠れた行のバッジを打っても見えないため）
  const shouldCollapse = isLong && !expanded && !lineMode;

  // 範囲選択したら、選択範囲の上にアクションメニューを出す
  const handleTextSelect = () => {
    const selection = window.getSelection();
    const text = selection?.toString().trim();
    if (text && text.length > 0) {
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      setSelMenu({
        text,
        top: rect.top,
        left: rect.left + rect.width / 2,
      });
    } else {
      setSelMenu(null);
    }
  };

  // 選択 → レビュー: 選択を「対象（引用）」にしてノート入力へ。本文は別に書く。
  const openNote = () => {
    if (!selMenu) return;
    setNoteDraft({ quote: selMenu.text, top: selMenu.top, left: selMenu.left, text: '' });
    setSelMenu(null);
    window.getSelection()?.removeAllRanges();
  };

  // ノート入力欄は見出しを掴んで動かせる（選択箇所の真上に出ると本文が隠れるため）。
  // 位置は noteDraft の top/left（transform で中央上に寄せた基準点）を、箱の左上の移動量から計算し直す
  const handleNoteDragStart = (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const el = noteRef.current;
    if (!el) return;
    e.preventDefault();
    const start = el.getBoundingClientRect();
    const sx = e.clientX;
    const sy = e.clientY;
    const handle = e.currentTarget;
    handle.setPointerCapture?.(e.pointerId);
    const onMove = (ev) => {
      const { x, y } = dragTo(start, ev.clientX - sx, ev.clientY - sy, {
        width: window.innerWidth,
        height: window.innerHeight,
      });
      // translate(-50%, calc(-100% - 8px)) の逆算で基準点に戻す
      setNoteDraft((d) => (d ? { ...d, left: x + start.width / 2, top: y + start.height + 8 } : d));
    };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  const saveNote = () => {
    if (!noteDraft) return;
    const text = (noteDraft.text || '').trim();
    if (!text) return;
    const anchor = { type: 'message', messageUuid: message.uuid || null, quote: noteDraft.quote };
    onAddAnchoredReview?.({ anchor, text });
    setNoteDraft(null);
  };

  return (
    <div
      className={`chat-message ${isHuman ? 'human' : 'assistant'} ${
        message.sender ? `sender-${message.sender.kind}` : ''
      } ${isHistory ? 'history' : ''} ${pickTarget ? 'msg-pick-target' : ''} ${lineMode ? 'msg-line-mode' : ''} ${
        pinned ? 'pinned' : ''
      }`}
      data-message-uuid={message.uuid || undefined}
    >
      <div className="chat-message-header">
        {pickNumber != null && (
          <span className="msg-pick-badge" title="この番号を打って Enter でレビュー対象にする">
            {pickNumber}
          </span>
        )}
        {/* 見出しは小さなアイコン＋時刻。人以外が入れたメッセージ（サブエージェントの報告など）だけ送り手を文字で出す */}
        {isHuman ? (
          message.sender ? (
            <span className="chat-role" title={message.sender?.name || undefined}>
              {senderLabel}
            </span>
          ) : (
            <TbUser className="chat-role-icon" aria-label="You" />
          )
        ) : (
          <TbSparkles className="chat-role-icon" aria-label={agentName} />
        )}
        <span className="chat-time">{new Date(message.timestamp).toLocaleTimeString('ja-JP')}</span>
        {/* ピンは時刻のすぐ右。ピン済みは印として常に出し（押すと外せる）、未ピンはホバー時だけ出す */}
        {onTogglePin && message.uuid ? (
          <button
            className={`pin-toggle ${pinned ? 'active chat-pinned-mark' : ''}`}
            onClick={() => onTogglePin(message, !pinned)}
            title={pinned ? 'ピンを外す' : 'ピン留め（Refs の「ピン」から見返せる）'}
            aria-label={pinned ? 'ピンを外す' : 'ピン留め'}
            aria-pressed={!!pinned}
          >
            {pinned ? <TbPinFilled /> : <TbPin />}
          </button>
        ) : (
          pinned && <TbPinFilled className="chat-pinned-mark" aria-label="ピン留め済み" />
        )}
        {/* 操作はホバー時だけ右上に出す */}
        <div className="header-actions">
          {isLong && (
            <button className="btn-header-action expand-toggle" onClick={() => setExpanded(!expanded)}>
              {expanded ? '折りたたむ' : '全文表示'}
            </button>
          )}
          {!isHuman && onPreviewMarkdown && (
            <button
              className="btn-header-action"
              onClick={() => onPreviewMarkdown(message.content, `${agentName} #${message.id}`)}
              title="サイドパネルでプレビュー"
            >
              Preview
            </button>
          )}
        </div>
      </div>

      {message.toolUses && message.toolUses.length > 0 && (
        <div className="tool-uses">
          {message.toolUses.map((tool) => (
            <ToolLine
              key={tool.id}
              tool={tool}
              flags={toolFlagMap.get(tool.id)}
              sessionCwd={sessionCwd}
              onOpenPreview={onOpenPreview}
              onOpenFileReview={onOpenFileReview}
            />
          ))}
        </div>
      )}
      {message.content && (
        <div
          ref={bodyRef}
          className={`chat-message-body ${shouldCollapse ? (isHiddenBody ? 'collapsed skill-collapsed' : 'collapsed') : ''} ${lineMode ? 'msg-line-mode' : ''}`}
          onMouseUp={!isHuman ? handleTextSelect : undefined}
        >
          {lineMode &&
            lineBadges.map((b) => (
              <span key={b.line} className="msg-line-badge" style={{ top: b.top }}>
                {b.line}
              </span>
            ))}
          {message.command ? (
            // スラッシュコマンド（スキル呼び出し）はタグを外してコマンド名を等幅で見せる
            <p className="slash-command-line">
              <code className="slash-command">{message.command.name}</code>
              {message.command.args && <span className="slash-command-args">{message.command.args}</span>}
            </p>
          ) : (
            <MarkdownContent
              content={message.content}
              sessionCwd={sessionCwd}
              onOpenPreview={onOpenPreview}
              onOpenFileReview={onOpenFileReview}
            />
          )}
        </div>
      )}

      {selMenu && !noteDraft && onAddAnchoredReview && (
        <div
          className="selection-menu"
          style={{ top: selMenu.top, left: selMenu.left }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button onClick={openNote}>レビューに追加</button>
        </div>
      )}

      {/* 動かすと後続のメッセージの下に潜るので body に出す（.chat-message の重なり順に縛られないように） */}
      {noteDraft &&
        createPortal(
          <div
            ref={noteRef}
            className="selection-note"
            style={{ top: noteDraft.top, left: noteDraft.left }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="selection-note-head" onPointerDown={handleNoteDragStart} title="ドラッグで移動">
              <TbGripHorizontal className="selection-note-grip" aria-hidden="true" />
              レビュー（送る）
            </div>
            <div className="selection-note-quote">
              “{noteDraft.quote.slice(0, 80)}
              {noteDraft.quote.length > 80 ? '…' : ''}”
            </div>
            <textarea
              className="selection-note-input"
              autoFocus
              value={noteDraft.text}
              onChange={(e) => setNoteDraft((d) => ({ ...d, text: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  saveNote();
                } else if (e.key === 'Escape') {
                  setNoteDraft(null);
                }
              }}
              placeholder="この箇所への指摘を書く（Cmd+Enterで追加）..."
              rows={3}
            />
            <div className="selection-note-actions">
              <button onClick={() => setNoteDraft(null)}>キャンセル</button>
              <button className="primary" onClick={saveNote} disabled={!noteDraft.text.trim()}>
                レビューに追加
              </button>
            </div>
          </div>,
          document.body,
        )}

      {shouldCollapse && (
        // 折りたたんだ本文の続き。本文の下に埋もれないよう、枠付きの小さなボタンで置く
        <button className="expand-bar" onClick={() => setExpanded(true)}>
          <TbChevronDown aria-hidden="true" />
          {senderKind === 'skill' ? 'スキルの手順を表示' : isHiddenBody ? '内容を表示' : '続きを表示'}
          {isHiddenBody && message.sender?.summary && (
            <span className="expand-bar-summary">{message.sender.summary}</span>
          )}
          <span className="expand-bar-count">{message.content.length.toLocaleString()} 文字</span>
        </button>
      )}
    </div>
  );
});

export default function ChatView({
  agentName = 'Claude',
  messages,
  sessionCwd,
  onAddAnchoredReview,
  jumpToUuid,
  onJumpDone,
  onOpenPreview,
  onPreviewMarkdown,
  onOpenFileReview,
  onPickMessageForReview,
  pins,
  onTogglePin,
  onOpenTaskNotice,
  sessionId,
}) {
  // 描画するメッセージ。WebFetch の結果（role: 'webfetch'）はリンク一覧のタイトル用で画面には出さないので、
  // ここで除いておく（messages のまま渡すと、見えないものが届いたときにも「↓ 新しいメッセージ」が出る）
  const shown = useMemo(() => messages.filter((m) => m.role !== 'webfetch' && m.role !== 'toolresult'), [messages]);
  // ツールの失敗・新規作成の印（tool_use の id → {error?, created?}）
  const toolResultIndex = useMemo(() => buildToolResultIndex(messages), [messages]);
  // 描画単位。ツールだけのメッセージが続いたら 1 つの束にまとめる
  const chatItems = useMemo(() => groupChatItems(shown), [shown]);

  // 最下部にいる間だけ新着に追従する（上を読んでいる最中に引き戻さない）
  const { scrollRef, onScroll, hasNew, scrollToBottom } = useStickToBottom(shown, sessionId);

  // ピン留め済みの uuid。ChatMessage には真偽値だけ渡して memo を崩さない
  const pinnedUuids = useMemo(() => pinnedUuidSet(pins), [pins]);

  // このセッションで公開した Artifact（URL ごとに 1 件）
  const artifacts = useMemo(() => collectArtifacts(messages), [messages]);

  // ── メッセージピック（Alt+R → 数字 → Enter でレビュー対象にする）─────────────
  // 番号は「新しいものが 1」。目に入るのは最新側なので、そこから数えられる方が探しやすい。
  const pickable = useMemo(
    // 本文の無いツールだけのメッセージは束に畳まれることがあり、引用する本文も無いので番号を振らない
    () => messages.filter((m) => m.uuid && (m.role === 'human' || m.role === 'assistant') && !isToolOnlyMessage(m)),
    [messages],
  );
  const pickNumbers = useMemo(() => {
    const map = new Map();
    pickable.forEach((m, i) => map.set(m.uuid, pickable.length - i));
    return map;
  }, [pickable]);

  // →← の全文表示／折りたたみ指示（対象メッセージへ nonce 付きで送る）
  const [expandCmd, setExpandCmd] = useState(null);
  // p / Tab で開くファイルリンクの選択位置と、HUD に出すファイル名
  const [pickFileIndex, setPickFileIndex] = useState(0);
  const [pickFiles, setPickFiles] = useState([]);
  const pickRef = useRef(null);

  // 番号 n のメッセージ要素（DOM）を引く
  const messageElOf = useCallback(
    (n) => {
      const msg = pickable[pickable.length - n];
      if (!msg?.uuid) return null;
      return scrollRef.current?.querySelector(`[data-message-uuid="${msg.uuid}"]`) || null;
    },
    [pickable, scrollRef],
  );

  const handlePickMessage = useCallback(
    (n, line) => {
      const msg = pickable[pickable.length - n];
      if (!msg || !onPickMessageForReview) return;
      // 行が指定されていれば、そのソース行に対応する表示ブロックの文を引用にする
      let quote;
      if (line != null) {
        const body = messageElOf(n)?.querySelector('.chat-message-body');
        const block = body ? blockForLine(collectSourceBlocks(body), line) : null;
        quote = (block?.textContent || (msg.content || '').split('\n')[line - 1] || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80);
      } else {
        quote = (msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      }
      if (!quote) quote = msg.role === 'human' ? humanSenderLabel(msg.sender) : agentName;
      const anchor = { type: 'message', messageUuid: msg.uuid, quote };
      if (line != null) anchor.line = line;
      onPickMessageForReview({ anchor });
    },
    [agentName, pickable, onPickMessageForReview, messageElOf],
  );

  // ピック中の Ctrl+D / Ctrl+U: 対象を半画面分先のメッセージ（2 段目なら行）へ飛ばす。
  // 番号ではなく画面上の位置で決める（長いメッセージが混ざると「n 件先」では移動量がぶれる）
  const jumpHalfScreen = useCallback(
    (direction, { target, subTarget }) => {
      const container = scrollRef.current;
      if (!container) return;
      const half = container.clientHeight / 2;
      let items;
      let current;
      if (pickRef.current?.sub != null && target != null) {
        const body = messageElOf(target)?.querySelector('.chat-message-body');
        items = body
          ? collectSourceBlocks(body)
              .filter(({ el }) => LEAF_BLOCKS.has(el.tagName))
              .map(({ el, line }) => ({ n: line, top: el.getBoundingClientRect().top }))
          : [];
        current = subTarget;
      } else {
        items = pickable
          .map((m) => {
            const el = container.querySelector(`[data-message-uuid="${m.uuid}"]`);
            return el ? { n: pickNumbers.get(m.uuid), top: el.getBoundingClientRect().top } : null;
          })
          .filter(Boolean);
        current = target;
      }
      // 同じ番号が並ぶ（同一行に複数ブロック）ことがあるので番号で重複排除し、画面上の並びに揃える
      const seen = new Set();
      items = items.filter((it) => it.n != null && !seen.has(it.n) && seen.add(it.n)).sort((a, b) => a.top - b.top);
      const next = halfScreenJump({ items, current, half, direction });
      if (next != null) pickRef.current?.setTarget(next);
    },
    [pickable, pickNumbers, messageElOf, scrollRef],
  );

  // ピック中の呼び出し側固有キー。→← は折りたたみ、Tab / p はファイルリンク、Ctrl+D/U は半画面ジャンプ
  const handlePickKey = useCallback(
    (e, { target, subTarget }) => {
      const scroll = halfPageScrollKey(e);
      if (scroll) {
        jumpHalfScreen(scroll, { target, subTarget });
        return true;
      }
      if (target == null) return false;
      const msg = pickable[pickable.length - target];
      if (!msg?.uuid) return false;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        setExpandCmd({ uuid: msg.uuid, expanded: e.key === 'ArrowRight', nonce: Date.now() });
        return true;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      const links = [...(messageElOf(target)?.querySelectorAll('.file-link') || [])];
      if (e.key === 'Tab' && !e.shiftKey) {
        // リンクが 1 つ以下でも握る（フォーカスがチャットの外へ飛ぶのを防ぐ）
        if (links.length > 1) setPickFileIndex((i) => (i + 1) % links.length);
        return true;
      }
      // 行を打っている最中の p は行番号の入力ではないので、1 段目のときだけプレビューを開く
      if (e.key === 'p' && pickRef.current?.sub == null) {
        if (links.length) {
          links[Math.min(pickFileIndex, links.length - 1)].click();
          pickRef.current?.clear();
        }
        return true;
      }
      return false;
    },
    [pickable, messageElOf, pickFileIndex, jumpHalfScreen],
  );

  const pick = useNumberPick({
    // プレビューのドロワーが開いている間はそちらの行ピックが対象なので譲る
    enabled: useCallback(() => !isBlockingDrawerOpen(), []),
    max: pickable.length,
    // 入力欄に打った数字を誤って拾わないよう、チャットでは Alt+R での開始を必須にする
    allowBareDigits: false,
    // 上に行くほど番号が大きいので、↑ で番号を増やす（2 段目の行には効かせない）
    invertArrows: true,
    // `.` で 2 段目（メッセージ内の行）へ。上限は本文の行数
    allowSub: true,
    subMax: (n) => (pickable[pickable.length - n]?.content || '').split('\n').length,
    onKey: handlePickKey,
    onPick: handlePickMessage,
  });
  pickRef.current = pick;

  // 打鍵中の対象が画面外なら寄せる
  useEffect(() => {
    if (!pick.active || pick.target == null) return;
    messageElOf(pick.target)?.scrollIntoView({ block: 'nearest' });
  }, [pick.active, pick.target, messageElOf]);

  // `.` で 2 段目に入った瞬間だけ、対象を全文表示にする（隠れた行は指せないため）
  const prevSubRef = useRef(null);
  useEffect(() => {
    const prev = prevSubRef.current;
    prevSubRef.current = pick.sub;
    if (prev != null || pick.sub !== '' || pick.target == null) return;
    const msg = pickable[pickable.length - pick.target];
    if (msg?.uuid) setExpandCmd({ uuid: msg.uuid, expanded: true, nonce: Date.now() });
  }, [pick.sub, pick.target, pickable]);

  // 対象メッセージ内のファイルリンクを拾い、選択中の 1 つを強調する。
  // ChatMessage の memo を崩さないよう className ではなく DOM 直接操作で付け外しする
  useEffect(() => {
    if (!pick.active || pick.target == null) {
      setPickFiles((prev) => (prev.length ? [] : prev));
      return;
    }
    const links = [...(messageElOf(pick.target)?.querySelectorAll('.file-link') || [])];
    setPickFiles(links.map((el) => el.textContent || ''));
    if (!links.length) return;
    const link = links[Math.min(pickFileIndex, links.length - 1)];
    link.classList.add('msg-pick-file');
    return () => link.classList.remove('msg-pick-file');
  }, [pick.active, pick.target, pickFileIndex, messageElOf, expandCmd]);

  // セッション（タブ）を切り替えたら、前のセッションで選んでいた番号・行・全文表示の指示を捨てる。
  // ChatView はタブをまたいで同じインスタンスなので、残すと別セッションのメッセージを指してしまう
  const pickClear = pick.clear;
  useEffect(() => {
    pickClear();
    setExpandCmd(null);
  }, [sessionId, pickClear]);

  // ピックを抜けたらファイル選択位置を戻す
  useEffect(() => {
    if (!pick.active) setPickFileIndex(0);
  }, [pick.active]);

  // 打鍵中の数字が範囲外（丸められた）なら HUD を赤くする。2 段目に入っていればそちらを見る
  const pickHudInvalid =
    pick.sub == null
      ? pick.target == null || Number(pick.buffer) !== pick.target
      : pick.subTarget == null || Number(pick.sub) !== pick.subTarget;

  // Refs ドロワーなどから指定の messageUuid へスクロール（ベストエフォート）
  useEffect(() => {
    if (!jumpToUuid || !scrollRef.current) return;
    // 束に畳まれたツール呼び出しは個別の要素が無いので、束の見出しへ飛ぶ
    const el =
      scrollRef.current.querySelector(`[data-message-uuid="${jumpToUuid}"]`) ||
      scrollRef.current.querySelector(`[data-tool-uuids~="${jumpToUuid}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('comment-jump-highlight');
      setTimeout(() => el.classList.remove('comment-jump-highlight'), 1500);
    }
    onJumpDone?.();
  }, [jumpToUuid, onJumpDone, scrollRef]);

  return (
    // タスク通知の行から開くハンドラ。ChatMessage（memo）の props に足さず Context で渡す
    <TaskNoticeContext.Provider value={onOpenTaskNotice || null}>
      <div
        className="chat-view"
        data-review={onPickMessageForReview ? undefined : 'off'}
        ref={scrollRef}
        onScroll={onScroll}
      >
        {shown.length > 0 && <ArtifactStrip artifacts={artifacts} />}
        {shown.length === 0 ? (
          <div className="chat-empty">Chat モード — Claude の出力がここに表示されます</div>
        ) : (
          chatItems.map((item, i) => {
            const last = item.kind === 'tools' ? item.messages[item.messages.length - 1] : item.message;
            const next = chatItems[i + 1];
            const nextFirst = next && (next.kind === 'tools' ? next.messages[0] : next.message);
            const showDivider = last.isHistory && nextFirst && !nextFirst.isHistory;
            if (item.kind === 'tools') {
              return (
                <div key={item.key}>
                  <ToolGroup
                    messages={item.messages}
                    resultIndex={toolResultIndex}
                    sessionCwd={sessionCwd}
                    onOpenPreview={onOpenPreview}
                    onOpenFileReview={onOpenFileReview}
                  />
                  {showDivider && <div className="history-divider">--- 過去の会話 / ここから新規 ---</div>}
                </div>
              );
            }
            const msg = item.message;
            return (
              <div key={msg.id}>
                <ChatMessage
                  agentName={agentName}
                  message={msg}
                  sessionCwd={sessionCwd}
                  onAddAnchoredReview={onAddAnchoredReview}
                  onOpenPreview={onOpenPreview}
                  onPreviewMarkdown={onPreviewMarkdown}
                  onOpenFileReview={onOpenFileReview}
                  // ピック中だけ番号を渡す（それ以外は undefined のままで memo を効かせる）
                  pickNumber={pick.active ? (pickNumbers.get(msg.uuid) ?? null) : undefined}
                  pickTarget={pick.active && pick.target != null && pickNumbers.get(msg.uuid) === pick.target}
                  pickLine={
                    pick.active && pick.sub != null && pickNumbers.get(msg.uuid) === pick.target
                      ? pick.subTarget
                      : undefined
                  }
                  expandCmd={expandCmd?.uuid === msg.uuid ? expandCmd : undefined}
                  pinned={!!msg.uuid && pinnedUuids.has(msg.uuid)}
                  onTogglePin={onTogglePin}
                  toolFlags={toolFlagsKey(msg.toolUses, toolResultIndex)}
                />
                {showDivider && <div className="history-divider">--- 過去の会話 / ここから新規 ---</div>}
              </div>
            );
          })
        )}

        {hasNew && (
          <button className="scroll-to-latest" onClick={scrollToBottom}>
            ↓ 新しいメッセージ
          </button>
        )}

        {/* メッセージピックの打鍵中に「今どのメッセージを指しているか」を出す */}
        {pick.active && (
          <div className="msg-pick-hud" data-mode={pick.sub == null ? 'message' : 'line'}>
            <span className={`msg-pick-hud-value ${pickHudInvalid ? 'invalid' : ''}`}>
              #{pick.buffer || '_'}
              {pick.sub != null && `.${pick.sub || '_'}`}
            </span>
            {pickFiles.length > 0 && (
              <span className="msg-pick-hud-file">
                📄 {pickFiles[Math.min(pickFileIndex, pickFiles.length - 1)]} (
                {Math.min(pickFileIndex, pickFiles.length - 1) + 1}/{pickFiles.length})
                {pickFiles.length > 1 && ' · Tab で切替'}
              </span>
            )}
            <span className="msg-pick-hud-hint">
              {pick.sub == null
                ? 'Enter 指摘 / . 行を指定 / ↑↓ 移動 / →← 全文表示 / p プレビュー / Esc 取消'
                : '行番号を打つ / Enter 指摘 / ↑↓ 行を移動 / ⌫ 戻る'}
            </span>
          </div>
        )}
      </div>
    </TaskNoticeContext.Provider>
  );
}
