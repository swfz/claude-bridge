import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import './TabHoverCard.css';

const EDGE_MARGIN = 8;

// サイドバーのタブにマウスを乗せたときの詳細カード。1 行の行には出さない情報（モデル・使用率の数値・パスなど）を載せる。
// サイドバーは overflow: hidden なので body に portal で出し、右隣に置く。
// 操作は持たないので pointer-events は切る（行のボタンや隣の行の操作を邪魔しない）
export default function TabHoverCard({ anchor, title, rows }) {
  const ref = useRef(null);

  // 中身で高さが変わるので毎回測り、画面の下にはみ出す分だけ上へずらす
  useLayoutEffect(() => {
    const el = ref.current;
    const maxTop = window.innerHeight - el.offsetHeight - EDGE_MARGIN;
    el.style.top = `${Math.max(EDGE_MARGIN, Math.min(anchor.top, maxTop))}px`;
  });

  return createPortal(
    <div
      ref={ref}
      className="tab-card"
      role="tooltip"
      style={{ left: anchor.left, maxWidth: `min(420px, calc(100vw - ${anchor.left + EDGE_MARGIN}px))` }}
    >
      <div className="tab-card-title">{title}</div>
      <dl className="tab-card-rows">
        {rows.map(({ label, value, mono, color }) => (
          <div key={label} className="tab-card-row">
            <dt>{label}</dt>
            <dd className={mono ? 'mono' : undefined} style={color ? { color } : undefined}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </div>,
    document.body,
  );
}
