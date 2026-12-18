import { useEffect, useMemo, useRef, useState } from 'react';
import { contextColorFor, contextPercent, formatTokens } from '../utils/contextUsage.js';
import {
  formatDuration,
  formatTurnTime,
  mainRepository,
  prLabel,
  relativeToCwd,
  targetTurnIndexes,
} from '../utils/sessionTurns.js';
import useResizableWidth from '../hooks/useResizableWidth.js';
import './SessionDetailDrawer.css';
import SessionIdCopy from './SessionIdCopy.jsx';
import { ContextPanel, SubagentPanel } from './SessionInsight.jsx';

// 選んだ幅を覚える localStorage のキー。最小幅は CSS の min-width と同じ
export const SESSION_DETAIL_WIDTH_STORAGE_KEY = 'sessionDetailWidth';
const DRAWER_MIN_WIDTH = 420;

const TABS = [
  { key: 'turns', label: 'ターン' },
  { key: 'subagents', label: 'サブエージェント' },
  { key: 'context', label: 'コンテキスト' },
];

// ホームの「セッション詳細」。ユーザーの指示 1 件を 1 ターンとして、時刻・トークン・
// 所要時間・コンテキスト量と、そのターンで作ったコミット・PR・編集したファイルを並べる。
// 「この時間に何をしていたか」を開かずに振り返るためのもので、データはパネルを開いたときに取る。
// target に startMs（と endMs）があれば、その時刻の指示に色を付けて見える位置までスクロールする。
// target.tab で開くタブを選べる（既定はターン）。サブエージェントとコンテキストのタブのデータ（insight）は、
// そのタブを開いたときに取る
export default function SessionDetailDrawer({ target, data, onRequest, insight, onRequestInsight, onOpen, onClose }) {
  const sessionId = target?.sessionId;
  const projectDir = target?.projectDir;
  const [tab, setTab] = useState(target?.tab || 'turns');
  const drawerRef = useRef(null);
  const { width: resizedWidth, handleProps: resizeHandleProps } = useResizableWidth({
    elementRef: drawerRef,
    storageKey: SESSION_DETAIL_WIDTH_STORAGE_KEY,
    min: DRAWER_MIN_WIDTH,
    label: 'セッション詳細の幅を変える',
  });
  // 背景のクリックで閉じるのは、押し始めも背景だったときだけ（幅のつまみをドラッグして背景で離すと、
  // click は共通の祖先＝背景に届き、閉じてしまうため）
  const downOnOverlayRef = useRef(false);
  const drawerStyle = resizedWidth != null ? { width: resizedWidth, maxWidth: 'none', minWidth: 0 } : undefined;
  // 開いたまま別のセッションに切り替わったら、そのセッションの開き方のタブに戻す
  const [shownSession, setShownSession] = useState(sessionId);
  if (shownSession !== sessionId) {
    setShownSession(sessionId);
    setTab(target?.tab || 'turns');
  }

  useEffect(() => {
    if (sessionId && projectDir) onRequest({ sessionId, projectDir });
  }, [sessionId, projectDir, onRequest]);

  const currentInsight = insight && insight.sessionId === sessionId ? insight : null;
  // 開いている間は、同じセッションならタブを行き来しても取り直さない。開き直したら（マウントし直したら）取り直す
  // （App に残っている前回の分は、動いているセッションでは古い）
  const requestedRef = useRef(null);
  const needsInsight = tab !== 'turns';
  useEffect(() => {
    if (!needsInsight || !sessionId || !projectDir || requestedRef.current === sessionId) return;
    requestedRef.current = sessionId;
    onRequestInsight?.({ sessionId, projectDir });
  }, [needsInsight, sessionId, projectDir, onRequestInsight]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const current = data && data.sessionId === sessionId ? data : null;
  const turns = useMemo(() => current?.turns || [], [current]);
  const repository = useMemo(() => mainRepository(turns), [turns]);
  const totals = current?.totals;

  const { startMs, endMs } = target;
  const targets = useMemo(() => targetTurnIndexes(turns, { startMs, endMs }), [turns, startMs, endMs]);
  const bodyRef = useRef(null);
  useEffect(() => {
    const body = bodyRef.current;
    const first = body?.querySelector('.session-turn.target');
    if (!first) return;
    // 前の指示も少し見えるよう、上から 1/4 の位置に置く
    body.scrollTop += first.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientHeight / 4;
  }, [targets]);

  return (
    <div
      className="session-detail-overlay"
      onMouseDown={(e) => (downOnOverlayRef.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (e.target === e.currentTarget && downOnOverlayRef.current) onClose();
      }}
    >
      <aside className="session-detail" ref={drawerRef} style={drawerStyle}>
        <div className="session-detail-resize" {...resizeHandleProps} />
        <header className="session-detail-header">
          <div className="session-detail-title-area">
            <span className="session-detail-title">{target.title || sessionId.slice(0, 8)}</span>
            <div className="session-detail-sub">
              <span className="session-detail-cwd" title={target.cwd}>
                {target.cwd}
              </span>
              <SessionIdCopy id={sessionId} />
            </div>
          </div>
          <button className="home-action primary" onClick={() => onOpen(target)}>
            開く
          </button>
          <button className="session-detail-close" onClick={onClose} title="閉じる（Esc）">
            ×
          </button>
        </header>

        {/* 届く前も同じ高さで置いておく（下のタブを後から押し下げない） */}
        <div className="session-detail-totals">
          {totals && (
            <>
              <span>指示 {totals.prompts}</span>
              <span>{formatTokens(totals.tokens)} tok</span>
              {totals.durationMs > 0 && <span>{formatDuration(totals.durationMs)}</span>}
              <span>コミット {totals.commits}</span>
              <span>PR {totals.prs}</span>
              <span>変更 {totals.editedFiles} ファイル</span>
            </>
          )}
        </div>

        <div className="session-detail-tabs" role="tablist">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={`session-detail-tab${tab === item.key ? ' active' : ''}`}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="session-detail-body" ref={bodyRef}>
          {tab !== 'turns' ? (
            currentInsight?.error ? (
              <p className="session-detail-empty">{currentInsight.error}</p>
            ) : !currentInsight ? (
              <p className="session-detail-empty">読み込み中…</p>
            ) : tab === 'subagents' ? (
              <SubagentPanel insight={currentInsight} />
            ) : (
              <ContextPanel insight={currentInsight} />
            )
          ) : current?.error ? (
            <p className="session-detail-empty">{current.error}</p>
          ) : !current ? (
            <p className="session-detail-empty">読み込み中…</p>
          ) : turns.length === 0 ? (
            <p className="session-detail-empty">指示がありません</p>
          ) : (
            <ol className="session-turns">
              {turns.map((turn, i) => {
                const pct = turn.contextUsage ? contextPercent(turn.contextUsage) : null;
                return (
                  <li
                    key={`${turn.startedAt}-${i}`}
                    className={`session-turn${targets.includes(i) ? ' target' : ''}`}
                    aria-current={targets.includes(i) || undefined}
                  >
                    <div className="session-turn-head">
                      <span className="session-turn-index">{i + 1}.</span>
                      <span className="session-turn-time">
                        {formatTurnTime(turn.startedAt, turns[i - 1]?.startedAt)}
                      </span>
                      <span className="session-turn-prompt" title={turn.prompt}>
                        {turn.prompt}
                      </span>
                      <span className="session-turn-stats">
                        {turn.tokens.total > 0 && <span>{formatTokens(turn.tokens.total)} tok</span>}
                        {turn.durationMs > 0 && <span>{formatDuration(turn.durationMs)}</span>}
                        {pct !== null && <span style={{ color: contextColorFor(pct) }}>ctx {pct}%</span>}
                      </span>
                    </div>
                    {(turn.commits.length > 0 || turn.prs.length > 0 || turn.editedFiles.length > 0) && (
                      <ul className="session-turn-outcomes">
                        {turn.commits.map((commit, j) => (
                          <li key={`c${j}`} className="session-turn-commit">
                            <span className="session-turn-hash">{commit.hash || '-------'}</span>
                            {commit.subject}
                          </li>
                        ))}
                        {(turn.prs.length > 0 || turn.editedFiles.length > 0) && (
                          <li className="session-turn-misc">
                            {turn.prs.map((pr) => (
                              <a
                                key={pr.url}
                                href={pr.url}
                                target="_blank"
                                rel="noreferrer"
                                className="session-turn-pr"
                              >
                                PR {prLabel(pr, repository)}
                              </a>
                            ))}
                            {turn.editedFiles.length > 0 && (
                              <span
                                className="session-turn-files"
                                title={turn.editedFiles.map((f) => relativeToCwd(f, target.cwd)).join('\n')}
                              >
                                変更 {turn.editedFiles.length} ファイル
                              </span>
                            )}
                          </li>
                        )}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </aside>
    </div>
  );
}
