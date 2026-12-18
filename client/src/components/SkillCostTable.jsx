import { useMemo, useState } from 'react';
import { SKILL_COST_TITLE, formatShare, sortSkillCostRows } from '../utils/analytics.js';
import { formatCount, formatTokens } from '../utils/heatmap.js';

// 列。sort は並べ替えのキー、first は最初にクリックしたときの向き
const COLUMNS = [
  { key: 'name', label: 'スキル', first: 'asc', className: 'name' },
  { key: 'resident', label: '固定', title: '一覧の名前と description × 載せて送ったリクエスト数' },
  { key: 'sends', label: '送信', title: '一覧を載せて送った API リクエスト数' },
  { key: 'perSend', label: '1 回', title: 'リクエスト 1 回あたりの固定' },
  { key: 'exec', label: '変動', title: '呼んだスキルの本文 × 載せて送ったリクエスト数' },
  { key: 'used', label: '使用', title: 'スキルを呼んだセッション数' },
  { key: 'perUse', label: '1 回', title: '1 セッションあたりの変動（変動 ÷ 使用）' },
  { key: 'ratio', label: '比', first: 'asc', title: '変動 ÷ 固定。小さいほど、一覧に載せている割に使っていない' },
];

const formatRatio = (row) => {
  if (row.unused) return '未使用';
  if (row.ratio === null) return '—';
  return row.ratio >= 10 ? row.ratio.toFixed(0) : row.ratio.toFixed(2);
};

// 固定（左）と変動（右）を、中央の軸から左右に伸ばす。長さは表の中の最大値との比
function CostBar({ row, max }) {
  const pct = (value) => `${max > 0 ? (value / max) * 100 : 0}%`;
  return (
    <span className="skill-cost-bar">
      <span className="skill-cost-half resident">
        <span className="skill-cost-fill" style={{ width: pct(row.resident) }} />
      </span>
      <span className="skill-cost-half exec">
        <span className="skill-cost-fill" style={{ width: pct(row.exec) }} />
      </span>
    </span>
  );
}

// スキルのコスパ。スキルごとの固定と変動の推定トークンを並べ、見出しのクリックで並べ替える
export default function SkillCostTable({ data, empty }) {
  const [sort, setSort] = useState({ key: 'ratio', dir: 'asc' });
  const rows = useMemo(() => sortSkillCostRows(data.rows, sort.key, sort.dir), [data.rows, sort]);
  const max = Math.max(0, ...data.rows.flatMap((row) => [row.resident, row.exec]));
  const onSort = (column) =>
    setSort((prev) =>
      prev.key === column.key
        ? { key: column.key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key: column.key, dir: column.first || 'desc' },
    );
  return (
    <section className="analytics-block skill-cost">
      <h3 title={SKILL_COST_TITLE}>
        スキルのコスパ
        {rows.length > 0 && <span className="analytics-count"> {rows.length} 件</span>}
      </h3>
      <div className="analytics-note">
        {rows.length > 0 && (
          <>
            <span className="skill-cost-unused">
              未使用 {data.unused} 件 · {formatTokens(data.unusedTokens)}
            </span>
            （一覧の {formatShare(data.unusedShare)}）
            {data.unsplit > 0 && (
              <span
                className="skill-cost-unsplit"
                title="スキル名の付いていない古い形式（2026-05 以前）の一覧は、スキルごとに分けられないので表に含めていない"
              >
                · スキルごとに分けられない一覧 {formatTokens(data.unsplit)}
              </span>
            )}
            <span className="analytics-legend-item skill-cost-legend">
              <span className="analytics-swatch skill-cost-resident" />
              固定
              <span className="analytics-swatch skill-cost-exec" />
              変動
            </span>
          </>
        )}
      </div>
      <div className="skill-cost-table" role="table" aria-label="スキルのコスパ">
        <div className="skill-cost-row skill-cost-head" role="row">
          {COLUMNS.map((column) => (
            <span
              key={column.key}
              role="columnheader"
              className={`skill-cost-head-cell ${column.className || 'num'}`}
              aria-sort={sort.key === column.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            >
              <button
                type="button"
                className={`skill-cost-sort ${column.className || 'num'}${sort.key === column.key ? ' on' : ''}`}
                title={column.title}
                onClick={() => onSort(column)}
              >
                {column.label}
                <span className="skill-cost-arrow">
                  {sort.key === column.key ? (sort.dir === 'asc' ? '▲' : '▼') : ''}
                </span>
              </button>
            </span>
          ))}
          <span className="skill-cost-axis" role="columnheader">
            ◀ 固定 | 変動 ▶
          </span>
        </div>
        <div className="skill-cost-body">
          {rows.length === 0 && <div className="analytics-empty">{empty}</div>}
          {rows.map((row) => (
            <div
              key={row.name}
              className={`skill-cost-row${row.unused ? ' unused' : ''}`}
              role="row"
              title={`${row.name}\n固定 ${formatTokens(row.resident)}（${formatCount(row.sends)} 回送信）\n変動 ${formatTokens(row.exec)}（${formatCount(row.used)} セッション）`}
            >
              <span className="name" role="cell">
                {row.name}
              </span>
              <span className="num" role="cell">
                {formatTokens(row.resident)}
              </span>
              <span className="num" role="cell">
                {formatCount(row.sends)}
              </span>
              <span className="num" role="cell">
                {formatTokens(Math.round(row.perSend))}
              </span>
              <span className="num" role="cell">
                {row.exec > 0 ? formatTokens(row.exec) : ''}
              </span>
              <span className="num" role="cell">
                {row.used > 0 ? formatCount(row.used) : ''}
              </span>
              <span className="num" role="cell">
                {row.perUse ? formatTokens(Math.round(row.perUse)) : ''}
              </span>
              <span className={`num ratio${row.unused ? ' unused' : ''}`} role="cell">
                {formatRatio(row)}
              </span>
              <span role="cell">
                <CostBar row={row} max={max} />
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
