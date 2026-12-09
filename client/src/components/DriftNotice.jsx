import { useEffect, useRef, useState } from 'react';
import { TbAlertTriangle, TbCheck, TbCopy, TbX } from 'react-icons/tb';
import { driftCountLabel, driftEntryView, driftTriggerTitle } from '../utils/formatDrift.js';
import './DriftNotice.css';

const COPIED_MS = 1500;

// 保存先パスのコピー。コピー済みの印は同じ幅のアイコンと入れ替えるだけ（隣を動かさない）
function CopyPath({ path }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
    } catch (err) {
      console.warn('[copy] failed', err);
    }
  };
  return (
    <button
      type="button"
      className="drift-path"
      onClick={handleCopy}
      title={`画面のサンプル: ${path}（クリックでコピー）`}
      aria-label="画面のサンプルの保存先をコピー"
    >
      {copied ? <TbCheck aria-hidden="true" /> : <TbCopy aria-hidden="true" />}
      <span className="drift-path-text">{path}</span>
    </button>
  );
}

// トップバー右の「形式のずれ」の通知。Claude Code の画面・状態ファイルが想定と違ったとき
// （server/format-drift.js）だけ注意色のアイコンと件数を出す。場所は件数が無いときも確保して
// あり、出し入れで右隣の使用量メーターなどを動かさない。
export default function DriftNotice({ entries, shareMode, onDismiss }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const count = driftCountLabel(entries);

  useEffect(() => {
    if (!count) setOpen(false);
  }, [count]);

  // 外側クリック・Esc で閉じる
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => {
      if (!rootRef.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!count) return <div className="drift-notice" aria-hidden="true" />;

  const title = driftTriggerTitle(entries);
  const now = new Date();
  return (
    <div className="drift-notice" ref={rootRef}>
      <button
        type="button"
        className={`drift-trigger${open ? ' open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={title}
        title={title}
      >
        <TbAlertTriangle aria-hidden="true" />
        <span className="drift-count">{count}</span>
      </button>
      {open && (
        <div className="drift-popover" role="dialog" aria-label="Claude Code の画面・状態のずれ">
          <div className="drift-popover-head">
            <span className="drift-popover-title">画面・状態が想定と違います</span>
            <span className="drift-popover-sub">Claude Code の更新で描き方が変わった可能性があります</span>
          </div>
          <ul className="drift-list">
            {entries.map((entry) => {
              const v = driftEntryView(entry, { shareMode, now });
              return (
                <li key={v.id} className="drift-item">
                  <div className="drift-item-head">
                    <span className="drift-item-label">{v.label}</span>
                    <span className="drift-item-meta">
                      {v.version} · {v.count} 回 · {v.lastSeen}
                    </span>
                    <button
                      type="button"
                      className="drift-item-dismiss"
                      onClick={() => onDismiss(v.id)}
                      title="この通知を閉じる（画面のサンプルは残します）"
                      aria-label="この通知を閉じる"
                    >
                      <TbX aria-hidden="true" />
                    </button>
                  </div>
                  <div className="drift-item-message">{v.message}</div>
                  {v.sessionLabel && <div className="drift-item-session">{v.sessionLabel}</div>}
                  {v.savedPath && <CopyPath path={v.savedPath} />}
                </li>
              );
            })}
          </ul>
          <div className="drift-popover-foot">
            <button type="button" className="drift-dismiss-all" onClick={() => onDismiss()}>
              すべて閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
