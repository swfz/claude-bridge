import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TbMessageSearch, TbX } from 'react-icons/tb';
import { parseCwd } from '../utils/cwdLabel.js';
import { isEnterKey, isSearchShortcut, isShareModeShortcut, searchMoveDelta } from '../utils/keys.js';
import { formatElapsed } from '../utils/runningSessions.js';
import { splitSensitive } from '../utils/sensitiveSessions.js';
import SessionSearchContext, { Highlighted } from './SessionSearchContext.jsx';
import './SessionSearchDialog.css';

// 打ち終わるのを待つ時間と、索引を作っている間に取り直す間隔
const DEBOUNCE_MS = 300;
const INDEXING_RETRY_MS = 2000;
const CONTEXT_DELAY_MS = 60;

// 過去の会話の中身の検索。どの画面の前面にも開くモーダル。左でセッションを選ぶと、右に当たった箇所の前後が出る。
// 行のクリックは本文中の session ID のクリックと同じで、開いていればそのタブへ移り、止まっていれば tmux で再開する
export default function SessionSearchDialog({
  query,
  onChangeQuery,
  onClose,
  result,
  includeHeadless,
  sensitive,
  shareMode,
  dirColorOf,
  connected,
  onSearch,
  context,
  onRequestContext,
  onOpen,
}) {
  const trimmed = query.trim();

  // connected: 切断中に送った要求は応答が返らないので、つながり直したら送り直す
  useEffect(() => {
    if (!trimmed) return undefined;
    const timer = setTimeout(() => onSearch(trimmed, includeHeadless), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed, includeHeadless, connected, onSearch]);

  // 索引を作っている間は、入った分から順に出す
  useEffect(() => {
    if (!result?.indexing || result.query !== trimmed) return undefined;
    const timer = setTimeout(() => onSearch(trimmed, includeHeadless), INDEXING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [result, trimmed, includeHeadless, onSearch]);

  // 打っている間は前の結果を残す（打つたびに一覧が消えて点滅しないように）
  const found = trimmed ? result?.sessions || [] : [];
  const { visible, hidden } = shareMode ? splitSensitive(found, sensitive) : { visible: found, hidden: [] };
  const waiting = !result || result.query !== trimmed;

  // キーボードで選んでいる行。索引の作成中に結果が増えても同じセッションを指すよう、番号ではなく ID で持つ
  const [selectedId, setSelectedId] = useState(null);
  const selectedIndex = Math.max(
    0,
    visible.findIndex((s) => s.sessionId === selectedId),
  );
  const selected = visible[selectedIndex];
  const listRef = useRef(null);

  // 選んでいるセッションの前後のやり取り。続けて動かしている間は取りに行かない
  const messageIds = selected?.matches.map((m) => m.id).join(',') || '';
  const contextKey = messageIds && `${result.query}\n${messageIds}`;
  useEffect(() => {
    if (!contextKey) return undefined;
    const [q, ids] = contextKey.split('\n');
    const timer = setTimeout(() => onRequestContext(contextKey, q, ids.split(',').map(Number)), CONTEXT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [contextKey, connected, onRequestContext]);
  const shownContext = contextKey && context?.key === contextKey ? context : null;
  let emptyContext = shownContext?.error;
  if (selected && !messageIds) emptyContext = selected.idMatch ? 'まだ発言がありません' : 'タイトルだけに一致しました';

  // 検索語が変わったら先頭に戻す
  useEffect(() => {
    setSelectedId(null);
    listRef.current?.scrollTo({ top: 0 });
  }, [trimmed]);

  // 開いている間は <dialog> の showModal() が後ろの画面を操作できなくし、フォーカスも中に留める。
  // close() してから外すと、開く前にフォーカスがあった場所（送信欄など）へ戻る
  const dialogRef = useRef(null);
  const inputRef = useRef(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    inputRef.current.focus();
    inputRef.current.select();
    return () => dialog.close();
  }, []);

  const handleKeyDown = (e) => {
    // 後ろの画面のキー操作（タブ移動・ピックなど）には渡さない。共有モードだけは、いつでもすぐ隠せるよう通す
    if (!isShareModeShortcut(e.nativeEvent)) e.stopPropagation();
    const delta = searchMoveDelta(e.nativeEvent);
    if (delta) {
      // Ctrl+Shift+J / K はブラウザの開発者ツールにも割り当てられているので、結果が無くても止める
      e.preventDefault();
      const next = visible[Math.min(visible.length - 1, Math.max(0, selectedIndex + delta))];
      if (!next) return;
      setSelectedId(next.sessionId);
      listRef.current?.querySelector(`[data-session="${next.sessionId}"]`)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (isSearchShortcut(e.nativeEvent)) {
      e.preventDefault();
      inputRef.current.focus();
      inputRef.current.select();
      return;
    }
    if (!isEnterKey(e.nativeEvent) || e.repeat || e.target.closest('button')) return;
    e.preventDefault();
    // 打ち直した直後は前の語の結果が残っているので、それは開かない
    if (!waiting && selected) onOpen(selected.sessionId);
  };

  let status = `${result?.total ?? 0} 件`;
  if (!trimmed) status = '';
  else if (waiting) status = '検索中…';
  else if (result.error) status = result.error;
  else if (result.indexing) status = `索引を作成中（${result.indexing.done} / ${result.indexing.total}）`;
  else if (result.total > result.sessions.length) status = `${result.total} 件中、新しい ${result.sessions.length} 件`;
  if (trimmed && !waiting && hidden.length > 0) status = `${visible.length} 件（共有モードで一部を非表示）`;

  return (
    <dialog
      ref={dialogRef}
      className="session-search"
      aria-label="会話の検索"
      onKeyDown={handleKeyDown}
      onCancel={(e) => {
        // Esc。閉じるのは state 側に任せる
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        // 枠の外（::backdrop）のクリックは dialog 自身に届く。中身は .session-search-body が覆っている
        if (e.target !== e.currentTarget) return;
        // 既定の動作に任せると、閉じて元の場所へ戻したフォーカスが外れる
        e.preventDefault();
        onClose();
      }}
    >
      {/* tabIndex: 本文をクリックしてもフォーカスを中に留め、キー操作を続けられるようにする */}
      <div className="session-search-body" tabIndex={-1}>
        <div className="session-search-header">
          <TbMessageSearch aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="session-search-input"
            placeholder="過去の会話を検索（空白区切りで絞り込み・セッション ID でも可）"
            aria-label="過去の会話を検索"
            value={query}
            maxLength={200}
            onChange={(e) => onChangeQuery(e.target.value)}
          />
          <span className="session-search-status">{status}</span>
          <button className="session-search-close" onClick={onClose} title="閉じる（Esc）" aria-label="閉じる">
            <TbX />
          </button>
        </div>
        <div className="session-search-columns">
          <div className="session-search-list" ref={listRef}>
            {visible.map((s, i) => {
              const { project } = parseCwd(s.cwd);
              const color = dirColorOf(s.cwd);
              const match = s.matches[0];
              return (
                <button
                  key={s.sessionId}
                  className={`session-search-row${i === selectedIndex ? ' selected' : ''}`}
                  data-session={s.sessionId}
                  // 選択は矢印で動かす。Tab でも移れると、選択の枠とフォーカスが別の行を指してしまう
                  tabIndex={-1}
                  aria-current={i === selectedIndex}
                  onClick={() => onOpen(s.sessionId)}
                  // enter ではなく move で見る（キーで一覧が動いたとき、止まっているポインタの下の行に選択を奪われないように）
                  onMouseMove={() => i !== selectedIndex && setSelectedId(s.sessionId)}
                  title={`クリックでこのセッションを tmux で開く（開いていればタブへ移る）\n${s.cwd}\n${s.sessionId}`}
                >
                  <span className="session-search-head">
                    <span
                      className={`home-dir-dot${color ? '' : ' none'}`}
                      style={color ? { background: color } : undefined}
                    />
                    <span className="session-search-project">{project}</span>
                    {s.idMatch && <span className="session-search-id">{s.sessionId.slice(0, 8)}</span>}
                    <span className="session-search-title">
                      <Highlighted text={s.title || s.sessionId.slice(0, 8)} query={result.query} />
                    </span>
                    <span className="session-search-time">{formatElapsed(s.updatedAt)}</span>
                  </span>
                  {match && (
                    <span className="session-search-match">
                      <span className="session-search-text">
                        <Highlighted text={match.text} query={result.query} />
                      </span>
                      {s.matchCount > 1 && <span className="session-search-count">{s.matchCount} か所</span>}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <SessionSearchContext
            groups={shownContext?.groups}
            focusId={selected?.matches[0]?.id}
            query={result?.query}
            empty={emptyContext}
          />
        </div>
      </div>
    </dialog>
  );
}
