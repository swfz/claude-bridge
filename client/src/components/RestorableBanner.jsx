import { useState } from 'react';
import { TbChevronDown, TbLoader2, TbPlayerPlay, TbTrash } from 'react-icons/tb';
import { parseCwd } from '../utils/cwdLabel.js';
import { isSensitive } from '../utils/sensitiveSessions.js';
import './RestorableBanner.css';

// 前回（ブリッジ / PC・WSL の再起動前）tmux で動いていたのに、いま動いていないセッションの一覧。
// サーバーの restorable_tabs をそのまま描き、「まとめて tmux で再開」で元の tmux セッション名・window 名に作り直す。
// 勝手に claude を起こさないよう、再開はボタンを押したときだけ。
//
// 再開と破棄の見分け: 再開は再生アイコン＋中立の枠（主の操作）、破棄はゴミ箱アイコン＋枠なしの薄い文字で
// hover だけ --danger。再開は Claude に何かを送る操作ではないのでピンク（--accent）は使わない。
export default function RestorableBanner({ restorable, sensitive, shareMode, onResume, onDismiss }) {
  const [open, setOpen] = useState(false);
  const all = restorable?.tabs ?? [];
  if (all.length === 0) return null;
  const resuming = Boolean(restorable.resuming);
  // 共有モードではセンシティブ指定のものは名前もパスも出さない（件数にだけ含める）
  const visible = shareMode ? all.filter((t) => !isSensitive(sensitive, t.claudeSessionId)) : all;
  const hiddenCount = all.length - visible.length;

  return (
    <div className="restorable-banner" data-testid="restorable-banner">
      <div className="restorable-head">
        <span className="restorable-text">
          前回 tmux で動いていた <strong>{all.length} 件</strong>のセッションが停止しています
        </span>
        {/* 開閉で文言を変えると幅が変わり右のボタンが動くので、文言は固定してシェブロンの向きで示す */}
        <button
          type="button"
          className={`restorable-toggle${open ? ' open' : ''}`}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title={open ? '一覧を閉じる' : '一覧を開く'}
        >
          <TbChevronDown className="restorable-icon restorable-chevron" aria-hidden="true" />
          一覧
        </button>
        <button
          type="button"
          className="restorable-resume"
          disabled={resuming}
          onClick={() => onResume()}
          title={resuming ? '再開中…' : `${all.length} 件をまとめて元の tmux セッション・window で再開する`}
          aria-label={resuming ? '再開中' : 'まとめて tmux で再開'}
        >
          {resuming ? (
            <TbLoader2 className="restorable-icon restorable-spin" aria-hidden="true" />
          ) : (
            <TbPlayerPlay className="restorable-icon" aria-hidden="true" />
          )}
          まとめて tmux で再開
        </button>
        <button
          type="button"
          className="restorable-dismiss"
          disabled={resuming}
          onClick={() => onDismiss()}
          title="再開せずに全件を一覧から消す"
          aria-label="すべて破棄"
        >
          <TbTrash className="restorable-icon" aria-hidden="true" />
          すべて破棄
        </button>
      </div>
      {open && (
        <ul className="restorable-list">
          {visible.map((t) => {
            const label = t.name || t.windowName || t.claudeSessionId.slice(0, 8);
            return (
              <li key={t.claudeSessionId} className="restorable-item">
                <span className="restorable-name-cell">
                  <span className="restorable-name" title={label}>
                    {label}
                  </span>
                  {t.wasTab && (
                    <span className="restorable-badge" title="ブリッジのタブとして開いていた">
                      タブ
                    </span>
                  )}
                </span>
                <span className="restorable-meta" title={shareMode ? undefined : t.cwd || undefined}>
                  {t.tmuxSession ? `${t.tmuxSession}${t.windowName ? ` / ${t.windowName}` : ''}` : 'tmux（既定の場所）'}
                  {t.cwd ? ` · ${parseCwd(t.cwd).project}` : ''}
                </span>
                <span className="restorable-actions">
                  <button
                    type="button"
                    className="restorable-item-action restorable-item-resume"
                    disabled={resuming}
                    onClick={() => onResume([t.claudeSessionId])}
                    title={`「${label}」を tmux で再開`}
                    aria-label={`${label} を再開`}
                  >
                    <TbPlayerPlay className="restorable-icon" aria-hidden="true" />
                    再開
                  </button>
                  <button
                    type="button"
                    className="restorable-item-action restorable-item-dismiss"
                    disabled={resuming}
                    onClick={() => onDismiss([t.claudeSessionId])}
                    title={`「${label}」を再開せずに一覧から消す`}
                    aria-label={`${label} を破棄`}
                  >
                    <TbTrash className="restorable-icon" aria-hidden="true" />
                    破棄
                  </button>
                </span>
              </li>
            );
          })}
          {hiddenCount > 0 && <li className="restorable-item restorable-hidden">他 {hiddenCount} 件（非表示）</li>}
        </ul>
      )}
    </div>
  );
}
