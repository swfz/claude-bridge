import { useMemo } from 'react';
import {
  MIN_CATEGORY_SESSIONS,
  MIN_SESSIONS,
  TOP_SHARE,
  compareTraits,
  scatterPoints,
  splitLongRun,
  traitSessions,
} from '../utils/longRunTraits.js';
import { STRETCH_TITLE, formatShare, formatStretch } from '../utils/analytics.js';
import { formatDuration, formatTokens } from '../utils/heatmap.js';
import './LongRunTraits.css';

const TOP_LABEL = `上位 ${TOP_SHARE * 100}%`;

const FORMATS = {
  share: formatShare,
  count: (value) => value.toFixed(1),
  chars: (value) => `${Math.round(value).toLocaleString()} 字`,
  tokens: formatTokens,
};
const formatValue = (kind, value) => (value === null ? '—' : FORMATS[kind](value));

// 2 群の値の棒。割合はそのまま、量は大きい方を 100% にする
function barWidths(kind, top, rest) {
  if (kind === 'share') return [top ?? 0, rest ?? 0];
  const larger = Math.max(top ?? 0, rest ?? 0);
  return larger > 0 ? [(top ?? 0) / larger, (rest ?? 0) / larger] : [0, 0];
}

function TraitTable({ rows }) {
  return (
    <div className="traits-table" role="table" aria-label="上位とそれ以外の特徴">
      <div className="traits-row traits-head" role="row">
        <span role="columnheader">特徴（差の大きい順）</span>
        <span role="columnheader">{TOP_LABEL}</span>
        <span role="columnheader">それ以外</span>
        <span role="columnheader" aria-label="比較" />
      </div>
      <div className="traits-body">
        {rows.map((row) => {
          const [topWidth, restWidth] = barWidths(row.kind, row.top, row.rest);
          return (
            <div key={row.key} className="traits-row" role="row" title={row.label}>
              <span className="traits-label" role="cell">
                {row.label}
              </span>
              <span className="traits-value top" role="cell">
                {formatValue(row.kind, row.top)}
              </span>
              <span className="traits-value" role="cell">
                {formatValue(row.kind, row.rest)}
              </span>
              <span className="traits-bars" role="cell" aria-hidden="true">
                <span className="traits-bar top" style={{ width: `${topWidth * 100}%` }} />
                <span className="traits-bar rest" style={{ width: `${restWidth * 100}%` }} />
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// 散布図の大きさ。viewBox の座標で、幅に合わせて拡大縮小する（高さはこの比で決まり、データでは変わらない）
const WIDTH = 480;
const HEIGHT = 260;
const R_MIN = 3;
const R_MAX = 12;
// 最大の点（右上の端）でも円が描画領域からはみ出さないよう、上と右は円の半径ぶん空ける
const PAD = { left: 52, right: R_MAX + 4, top: R_MAX + 4, bottom: 30 };

function Scatter({ points, onOpen }) {
  const maxTurns = Math.max(1, ...points.map((p) => p.turns));
  const maxContext = Math.max(1, ...points.map((p) => p.context));
  const maxActive = Math.max(1, ...points.map((p) => p.activeMs));
  const x = (turns) => PAD.left + (turns / maxTurns) * (WIDTH - PAD.left - PAD.right);
  const y = (context) => HEIGHT - PAD.bottom - (context / maxContext) * (HEIGHT - PAD.top - PAD.bottom);
  const r = (activeMs) => R_MIN + (R_MAX - R_MIN) * Math.sqrt(activeMs / maxActive);
  // 上位の点を後に描いて上に重ねる
  const ordered = [...points].sort((a, b) => Number(a.top) - Number(b.top) || b.activeMs - a.activeMs);
  const open = (point) =>
    onOpen({ sessionId: point.sessionId, projectDir: point.projectDir, cwd: point.cwd, title: point.title });
  return (
    <svg
      className="traits-scatter"
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      role="group"
      aria-label="ターン数と平均コンテキスト"
    >
      <line
        className="traits-axis"
        x1={PAD.left}
        y1={HEIGHT - PAD.bottom}
        x2={WIDTH - PAD.right}
        y2={HEIGHT - PAD.bottom}
      />
      <line className="traits-axis" x1={PAD.left} y1={PAD.top} x2={PAD.left} y2={HEIGHT - PAD.bottom} />
      <text className="traits-tick" x={PAD.left} y={HEIGHT - PAD.bottom + 14} textAnchor="middle">
        0
      </text>
      <text className="traits-tick" x={WIDTH - PAD.right} y={HEIGHT - PAD.bottom + 14} textAnchor="end">
        {maxTurns}
      </text>
      <text className="traits-tick" x={(PAD.left + WIDTH - PAD.right) / 2} y={HEIGHT - 4} textAnchor="middle">
        ターン数
      </text>
      <text className="traits-tick" x={PAD.left - 6} y={HEIGHT - PAD.bottom} textAnchor="end">
        0
      </text>
      <text className="traits-tick" x={PAD.left - 6} y={PAD.top + 8} textAnchor="end">
        {formatTokens(maxContext)}
      </text>
      <text
        className="traits-tick"
        x={14}
        y={(PAD.top + HEIGHT - PAD.bottom) / 2}
        textAnchor="middle"
        transform={`rotate(-90 14 ${(PAD.top + HEIGHT - PAD.bottom) / 2})`}
      >
        平均コンテキスト
      </text>
      {ordered.map((point) => {
        const label = [
          point.title || point.sessionId.slice(0, 8),
          point.project,
          `ターン ${point.turns} · 平均コンテキスト ${formatTokens(point.context)}`,
          `AI 稼働 ${formatDuration(point.activeMs)} · 最長 ${formatStretch(point.maxStretch)}`,
        ].join('\n');
        return (
          <circle
            key={point.sessionId}
            className={`traits-point${point.top ? ' top' : ''}`}
            cx={x(point.turns)}
            cy={y(point.context)}
            r={r(point.activeMs)}
            role="button"
            tabIndex={0}
            aria-label={label}
            onClick={() => open(point)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              open(point);
            }}
          >
            <title>{label}</title>
          </circle>
        );
      })}
    </svg>
  );
}

// 長く走れたセッションの特徴。期間内の一番長い連続稼働で並べた上位 20% とそれ以外を比べ、散布図を添える。
// 件数が足りないときも同じ高さを取る（後から届くデータで下を動かさない）
export default function LongRunTraits({ sessions, period, slice, loaded, onOpen }) {
  const rows = useMemo(() => traitSessions(sessions, { period, slice }), [sessions, period, slice]);
  const split = useMemo(() => splitLongRun(rows), [rows]);
  const comparison = useMemo(() => (split ? compareTraits(split) : []), [split]);
  const points = useMemo(
    () => (split ? scatterPoints(rows, new Set(split.top.map((row) => row.sessionId))) : []),
    [rows, split],
  );
  const empty = !loaded
    ? '集計中…'
    : `比べるにはこの期間に ${MIN_SESSIONS} 件以上のセッションが要ります（今は ${rows.length} 件）`;
  return (
    <section className="analytics-block traits">
      <h3
        title={`期間内の一番長い連続稼働でセッションを並べ、${TOP_LABEL}（切り上げ）とそれ以外の特徴を比べる。差は、割合なら差そのもの、量なら大きい方との比で、大きい順に並べる。スキル・モデル・プロジェクトは ${MIN_CATEGORY_SESSIONS} 件以上のセッションに出たものだけ\n${STRETCH_TITLE}`}
      >
        長く走れたセッションの特徴
        {rows.length > 0 && <span className="analytics-count"> {rows.length} 件</span>}
      </h3>
      <div className="analytics-note">
        {split && (
          <>
            <span className="analytics-legend-item">
              <span className="analytics-swatch traits-top" />
              {TOP_LABEL}（最長 {formatStretch(split.thresholdMs)} 以上）{split.top.length} 件
            </span>
            <span className="analytics-legend-item">
              <span className="analytics-swatch traits-rest" />
              それ以外 {split.rest.length} 件
            </span>
          </>
        )}
      </div>
      <div className="traits-grid">
        {split ? (
          <>
            <TraitTable rows={comparison} />
            <div className="traits-scatter-box">
              <Scatter points={points} onOpen={onOpen} />
            </div>
          </>
        ) : (
          <div className="analytics-empty traits-empty">{empty}</div>
        )}
      </div>
    </section>
  );
}
