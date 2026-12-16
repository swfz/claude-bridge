import { useEffect, useRef, useState } from 'react';
import { TbChevronDown, TbChevronUp, TbX } from 'react-icons/tb';
import './BtwOverlay.css';

// `/btw`（作業を止めずに横から質問する）の回答カード。入力欄の直上に置く。
// 回答は JSONL に残らず TUI の重ね表示にしか出ないので、サーバーが画面を読んで送ってくる
// （server/btw-overlay.js）。本文は画面の文字そのもの（Markdown には戻せない）なのでプレーンで出す。
// 操作はキーをサーバーへ送るだけで、状態は毎回サーバーが読み直した画面から来る

// 押してからカードが更新されるまでボタンを止める上限（画面が変わらず、サーバーが同じ内容を配らないとき用）
const PENDING_MAX_MS = 1500;

export default function BtwOverlay({ overlay, onKey }) {
  // 押したキーの結果（カードの更新）を待っている間は、ボタンを無効にする（連打で Escape を重ねて送らない）
  const [pending, setPending] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => {
    setPending(false);
    clearTimeout(timerRef.current);
  }, [overlay]);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  if (!overlay) return null;
  const press = (keys) => {
    if (pending) return;
    setPending(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setPending(false), PENDING_MAX_MS);
    onKey(keys);
  };
  const { question, answer, answering, scrollable } = overlay;
  return (
    <div className="btw-overlay" role="region" aria-label="/btw の回答">
      <div className="btw-overlay-head">
        <span className="btw-overlay-label">/btw</span>
        <span className="btw-overlay-question" title={question}>
          {question}
        </span>
        {scrollable && (
          <span className="btw-overlay-scroll">
            <span className="btw-overlay-note" title="回答が長く、TUI に見えている分だけを表示しています">
              見えている分だけ表示（↑↓ で TUI をスクロール）
            </span>
            <button
              type="button"
              className="btw-overlay-btn"
              onClick={() => press(['Up'])}
              disabled={pending}
              title="上へスクロール (↑)"
              aria-label="上へスクロール"
            >
              <TbChevronUp size={14} />
            </button>
            <button
              type="button"
              className="btw-overlay-btn"
              onClick={() => press(['Down'])}
              disabled={pending}
              title="下へスクロール (↓)"
              aria-label="下へスクロール"
            >
              <TbChevronDown size={14} />
            </button>
          </span>
        )}
        <button
          type="button"
          className="btw-overlay-btn btw-overlay-close"
          onClick={() => press(['Escape'])}
          disabled={pending}
          title="閉じる (Esc)。回答は会話に残りません"
        >
          <TbX size={14} />
          <span>閉じる (Esc)</span>
        </button>
      </div>
      <div className={`btw-overlay-body${answering ? ' answering' : ''}`}>{answering ? '回答中…' : answer}</div>
    </div>
  );
}
