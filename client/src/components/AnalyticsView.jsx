import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TbRefresh } from 'react-icons/tb';
import {
  APPROVAL_TITLE,
  AUTONOMY_TITLE,
  BUSY_PARTS,
  BUSY_PARTS_TITLE,
  INTERVENTIONS,
  LAUNCHES,
  PERIOD_PRESETS,
  SKILL_WEIGHT_COLUMNS,
  RUN_LABELS,
  RUN_SHARE_TITLE,
  STRETCH_LABELS,
  STRETCH_TITLE,
  approvalRows,
  approvalSummary,
  buildWeekRows,
  formatShare,
  formatStartedAt,
  formatStretch,
  keyMs,
  longTurnsOf,
  matchesSlice,
  mcpRows,
  modelRows,
  periodDays,
  presetPeriod,
  projectBusy,
  projectLabel,
  projectOptions,
  sessionRows,
  shiftPeriod,
  skillCostRows,
  skillWeightRows,
  skillRows,
  sumBusyParts,
  summarizePeriod,
  weekHeatLevel,
  weeksPeriod,
} from '../utils/analytics.js';
import { formatWeekRange, shiftWeek, startOfWeek } from '../utils/calendar.js';
import {
  ACTIVE_TIME_TITLE,
  barRatio,
  fetchedAtLabel,
  formatCount,
  formatDuration,
  formatTokens,
} from '../utils/heatmap.js';
import { isSensitive, splitSensitive } from '../utils/sensitiveSessions.js';
import { openSessionTarget } from '../utils/openSession.js';
import CalendarView from './CalendarView.jsx';
import SkillCostTable from './SkillCostTable.jsx';
import LongRunTraits from './LongRunTraits.jsx';
import SessionDetailDrawer from './SessionDetailDrawer.jsx';
import './AnalyticsView.css';

const orDash = (format) => (value) => (value === null || value === undefined ? '—' : format(value));

const ACTIVE = { key: 'activeMs', label: 'AI 稼働', format: orDash(formatDuration), title: ACTIVE_TIME_TITLE };
const PRS = {
  key: 'prs',
  label: 'PR',
  format: orDash(formatCount),
  title: 'セッションに出てきた PR の数（同じ PR は最初の日に 1 回）',
};
const TOKENS = {
  key: 'tokens',
  label: 'トークン',
  format: orDash(formatTokens),
  title: 'キャッシュの読み書きを含む合計。advisor は含まない',
};

// 12 週のヒートマップに並べる指標。この画面の主役（長く任せられたか）を先頭に置く
const TRENDS = [
  {
    key: 'longTurns',
    label: '15 分以上の指示（回）',
    format: orDash(formatCount),
    title: `15 分以上動き続けた指示の数\n${STRETCH_TITLE}`,
  },
  ACTIVE,
  { ...PRS, label: 'PR（件）' },
  TOKENS,
  { key: 'approvals', label: '承認だけの返事（回）', format: orDash(formatCount), title: APPROVAL_TITLE },
];

// 期間の数字。直前の同じ長さの期間の値を添える
const TILES = [
  ACTIVE,
  {
    key: 'longShare',
    label: '15 分以上走れた指示',
    format: formatShare,
    title: `指示のうち、15 分以上動き続けたものの割合\n${STRETCH_TITLE}`,
  },
  { key: 'medianMs', label: '1 指示の連続稼働', format: formatStretch, title: `中央値\n${STRETCH_TITLE}` },
  {
    key: 'turns',
    label: '指示',
    format: orDash(formatCount),
    title: '指示の数。claude -p は、絞り込みで選んだときだけ数える',
  },
  { key: 'headlessTurns', label: 'claude -p', format: orDash(formatCount), title: '定期実行などの非対話で動いた回数' },
  PRS,
  {
    key: 'commits',
    label: 'コミット',
    format: orDash(formatCount),
    title: '成功した git commit の数（--amend は除く）',
  },
  TOKENS,
];

// 指標 × 週のヒートマップ。単位が違うので、濃さは行（指標）ごとに最大の週を基準にする
function WeekHeatmap({ rows, period, thisWeek, onSelect }) {
  // 期間に重なる週。1 週だけならマスも枠で囲む（何週もあると枠だらけになるので、見出しだけにする）
  const overlapped = rows.filter((row) => row.period.to >= (period.from ?? '') && row.period.from <= period.to);
  const inRange = (row) => (overlapped.includes(row) ? ' selected' : '');
  const selected = (row) => (overlapped.length === 1 ? inRange(row) : '');
  return (
    <div className="analytics-heat">
      <div className="analytics-heat-row">
        <span />
        {rows.map((row) => (
          <span key={row.key} className={`analytics-heat-week${inRange(row)}`}>
            {formatStartedAt(row.startMs).split(' ')[0]}
            {row.startMs === thisWeek && <span className="analytics-heat-partial"> 途中</span>}
          </span>
        ))}
      </div>
      {TRENDS.map((trend) => {
        const max = Math.max(0, ...rows.map((row) => row[trend.key] || 0));
        return (
          <div key={trend.key} className="analytics-heat-row" data-metric={trend.key}>
            <span
              className="analytics-heat-label"
              title={`${trend.title}\n色の濃さは、この行で最大の週（${trend.format(max || null)}）を基準にした 5 段階`}
            >
              {trend.label}
            </span>
            {rows.map((row) => (
              <button
                key={row.key}
                type="button"
                tabIndex={-1}
                className={`analytics-heat-cell level-${weekHeatLevel(row[trend.key], max)}${selected(row)}`}
                title={`${formatWeekRange(row.startMs)}${row.startMs === thisWeek ? '（途中）' : ''}\n${trend.label} ${trend.format(row[trend.key])}`}
                onClick={() => onSelect(row.period)}
              >
                {trend.format(row[trend.key])}
              </button>
            ))}
          </div>
        );
      })}
    </div>
  );
}

// 割合の積み上げ棒。0 の部分は出さない。合計が 0 なら下地だけ
function ShareBar({ counts, kind }) {
  const total = counts.reduce((sum, n) => sum + n, 0);
  return (
    <span className="analytics-autonomy-bar">
      {total > 0 &&
        counts.map((count, i) =>
          count > 0 ? (
            <span key={i} className={`analytics-autonomy-part analytics-${kind}-${i}`} style={{ flexGrow: count }} />
          ) : null,
        )}
    </span>
  );
}

const countLines = (labels, counts) => labels.map((label, i) => `${label} ${formatCount(counts[i])}`);

// 週ごとの自律度。1 指示の連続稼働（中央値・P90）、任せられた度合い、人が介入するまでの区間の分布と、介入の内訳。
// ヒートマップと同じ 12 週で、行のクリックでその週を選ぶ。未取得でも 12 行の枠を出す
function AutonomyTrend({ rows, period, thisWeek, onSelect }) {
  const overlapped = (row) => row.period.to >= (period.from ?? '') && row.period.from <= period.to;
  const runLegend = RUN_LABELS.map((label, i) => (
    <span key={label} className="analytics-legend-item">
      <span className={`analytics-swatch analytics-run-${i}`} />
      {label}
    </span>
  ));
  const interventionLegend = INTERVENTIONS.map(({ key, label }, i) => (
    <span key={key} className="analytics-legend-item">
      <span className={`analytics-swatch analytics-intervention-${i}`} />
      {label}
    </span>
  ));
  return (
    <section className="analytics-block analytics-autonomy">
      <h3 title={AUTONOMY_TITLE}>週ごとの自律度</h3>
      <div className="analytics-note">
        <span className="analytics-autonomy-legend">区間 {runLegend}</span>
        <span className="analytics-autonomy-legend">介入 {interventionLegend}</span>
      </div>
      <div className="analytics-autonomy-row analytics-autonomy-head">
        <span>週</span>
        <span className="num" title={`1 指示の連続稼働の中央値\n${STRETCH_TITLE}`}>
          中央値
        </span>
        <span className="num" title={`1 指示の連続稼働の 90 パーセンタイル\n${STRETCH_TITLE}`}>
          P90
        </span>
        <span className="num" title={RUN_SHARE_TITLE}>
          任せた度合い
        </span>
        <span title={`人が介入するまでの区間の長さの分布（件数の割合）\n${AUTONOMY_TITLE}`}>介入までの区間</span>
        <span
          title={`区間を区切った介入の種類（件数の割合）。次の指示で区切れた区間（作業を終えた）は含まない\n${AUTONOMY_TITLE}`}
        >
          介入の内訳
        </span>
        <span className="num">介入</span>
      </div>
      {rows.map((row) => {
        const partial = row.startMs === thisWeek;
        const loaded = row.runs !== undefined;
        const title = loaded
          ? [
              `${formatWeekRange(row.startMs)}${partial ? '（途中）' : ''}`,
              `1 指示の連続稼働 中央値 ${formatStretch(row.medianMs)} · P90 ${formatStretch(row.p90Ms)}（${formatCount(row.turns)} 指示）`,
              `任せた度合い ${formatShare(row.runShare)}`,
              `区間 ${formatCount(row.runs)} 件: ${countLines(RUN_LABELS, row.runBuckets).join(' · ')}`,
              `介入 ${formatCount(row.interventionCount)} 回: ${countLines(
                INTERVENTIONS.map((item) => item.label),
                row.interventions,
              ).join(' · ')}`,
              `次の指示まで走りきった区間 ${formatCount(row.doneRuns)} 件`,
            ].join('\n')
          : undefined;
        return (
          <button
            key={row.key}
            type="button"
            className={`analytics-autonomy-row${overlapped(row) ? ' selected' : ''}`}
            data-week={row.key}
            title={title}
            onClick={() => onSelect(row.period)}
          >
            <span className="analytics-autonomy-week">
              {formatStartedAt(row.startMs).split(' ')[0]}
              {partial && <span className="analytics-heat-partial"> 途中</span>}
            </span>
            <span className="num">{formatStretch(row.medianMs)}</span>
            <span className="num">{formatStretch(row.p90Ms)}</span>
            <span className="num">{formatShare(row.runShare)}</span>
            <ShareBar counts={row.runBuckets || []} kind="run" />
            <ShareBar counts={row.interventions || []} kind="intervention" />
            <span className="num">{loaded ? formatCount(row.interventionCount) : '—'}</span>
          </button>
        );
      })}
    </section>
  );
}

// 日付の入力。キーボードで打っている途中や範囲外の日付は反映せず、離れたら元に戻す
function DateField({ value, onCommit, ...props }) {
  const [draft, setDraft] = useState(null);
  return (
    <input
      type="date"
      className="analytics-date"
      value={draft ?? value}
      onChange={(e) => {
        setDraft(e.target.value);
        if (e.target.value && e.target.validity.valid) onCommit(e.target.value);
      }}
      onBlur={() => setDraft(null)}
      {...props}
    />
  );
}

// 期間の指定。first は一番古い記録の日付
function PeriodForm({ period, onChange, first }) {
  const now = Date.now();
  const latest = weeksPeriod(now).to;
  const from = period.from ?? first ?? '';
  const limits = { min: first && first < from ? first : from, max: latest, disabled: !first };
  // 開始と終了が逆転したら、もう一方も同じ日に動かす。打っている途中の日付（11 月の「1」など）で動いた分が
  // 残らないよう、入力を始めたときの期間から計算する
  const base = useRef(null);
  const rememberBase = () => {
    base.current = { from, to: period.to };
  };
  const next = shiftPeriod(period, 1);
  const moves = [
    { label: '前の期間', icon: '◀', to: shiftPeriod(period, -1) },
    { label: '次の期間', icon: '▶', to: next && next.to <= latest ? next : null },
  ];
  return (
    <div className="analytics-period" role="group" aria-label="期間">
      <div className="activity-segmented">
        {PERIOD_PRESETS.map((preset) => {
          const target = presetPeriod(preset, now);
          const active = period.from === target.from && period.to === target.to;
          return (
            <button
              key={preset.key}
              type="button"
              className={`activity-segment${active ? ' active' : ''}`}
              aria-pressed={active}
              title={preset.count ? `今週までの ${preset.count} 週間（月曜始まり）` : '残っているログ全部'}
              onClick={() => onChange(target)}
            >
              {preset.label}
            </button>
          );
        })}
      </div>
      <DateField
        aria-label="開始日"
        value={from}
        {...limits}
        onFocus={rememberBase}
        onCommit={(value) => onChange({ from: value, to: value > base.current.to ? value : base.current.to })}
      />
      <span className="analytics-count">〜</span>
      <DateField
        aria-label="終了日"
        value={period.to}
        {...limits}
        onFocus={rememberBase}
        onCommit={(value) => onChange({ from: value < base.current.from ? value : base.current.from, to: value })}
      />
      {moves.map(({ label, icon, to }) => (
        <button
          key={label}
          type="button"
          className="cal-nav"
          onClick={() => onChange(to)}
          disabled={!to}
          title={`${label}（同じ長さだけずらす）`}
          aria-label={label}
        >
          {icon}
        </button>
      ))}
    </div>
  );
}

// 使い方の絞り込み。選択肢が届いても動かないよう、プルダウンの幅は固定する
function SliceBar({ launch, onLaunch, project, onProject, projects }) {
  return (
    <>
      <div className="activity-segmented" role="group" aria-label="起動のしかた">
        {LAUNCHES.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`activity-segment${launch === item.key ? ' active' : ''}`}
            aria-pressed={launch === item.key}
            title={item.title}
            onClick={() => onLaunch(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <select
        className={`analytics-slice-project${project ? ' active' : ''}`}
        aria-label="プロジェクト"
        value={project}
        onChange={(e) => onProject(e.target.value)}
      >
        <option value="">すべてのプロジェクト</option>
        {projects.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </>
  );
}

// 自分で呼んだ分（濃い）と Claude が呼んだ分（薄い）を 1 本の棒に並べる
function splitBar(human, value) {
  const at = (human / value) * 100;
  if (at === 0 || at === 100) return `var(--heat-${at ? 4 : 2})`;
  return `linear-gradient(90deg, var(--heat-4) calc(${at}% - 1px), transparent 0 calc(${at}% + 1px), var(--heat-2) 0)`;
}

const SKILL_LEGEND = (
  <>
    <span className="analytics-swatch human" />
    自分で呼んだ
    <span className="analytics-swatch claude" />
    Claude が呼んだ
  </>
);

// AI 稼働の内訳の凡例。期間の合計を添える
function BusyLegend({ items }) {
  const total = sumBusyParts(items);
  return BUSY_PARTS.map(({ key, label }) => (
    <span key={key} className="analytics-legend-item">
      <span className={`analytics-swatch busy-${key}`} />
      {label} {formatDuration(total[key])}
    </span>
  ));
}

const busyTitle = ({ label, value, parts }) =>
  [
    `${label} ${formatDuration(value)}`,
    ...BUSY_PARTS.map((part) => `${part.label} ${formatDuration(parts[part.key])}`),
  ].join('\n');

// 棒の中の内訳。0 の部分は出さない（短くても見えるよう、幅の下限は CSS で持つ）
function BusySegments({ parts }) {
  return BUSY_PARTS.filter(({ key }) => parts[key] > 0).map(({ key }) => (
    <span key={key} className={`analytics-bar-part busy-${key}`} style={{ flexGrow: parts[key] }} />
  ));
}

// 一覧に描く行数の上限（全期間では千件を超え、全部描くと重い）。残りは件数だけ出す
const SESSION_ROWS_MAX = 200;

// セッションの一覧。AI 稼働の多い順に、タイトル・プロジェクト・主な分類・内訳の割合を並べ、クリックで詳細を開く
function SessionList({ rows, empty, onOpen }) {
  const shown = rows.slice(0, SESSION_ROWS_MAX);
  return (
    <section className="analytics-block">
      <h3
        title={`AI 稼働の多い順。分類は、調査 / 実装 / 対話（調査系と編集系のツールの数を比べる）と、調査・編集以外で一番多く呼んだツールの種類（Bash・MCP・サブエージェント・その他）\n${BUSY_PARTS_TITLE}`}
      >
        セッション
        {rows.length > 0 && <span className="analytics-count"> {rows.length} 件</span>}
      </h3>
      <div className="analytics-note">{rows.length > 0 ? <BusyLegend items={rows} /> : ''}</div>
      <div className="analytics-sessions">
        {rows.length === 0 && <div className="analytics-empty">{empty}</div>}
        {shown.map((row) => (
          <button
            key={row.sessionId}
            type="button"
            className="analytics-session"
            title={[row.title || row.sessionId, busyTitle({ ...row, label: 'AI 稼働' })].join('\n')}
            onClick={() => onOpen(row)}
          >
            <span className="analytics-session-title">{row.title || row.sessionId.slice(0, 8)}</span>
            <span className="analytics-session-project">{row.project}</span>
            <span className="analytics-session-kind">{[row.phase, row.mainTool].filter(Boolean).join(' · ')}</span>
            <span className="analytics-bar-fill parts analytics-session-bar">
              <BusySegments parts={row.parts} />
            </span>
            <span className="analytics-session-value">{formatDuration(row.value)}</span>
          </button>
        ))}
        {rows.length > shown.length && (
          <div className="analytics-empty analytics-session-more">ほか {rows.length - shown.length} 件</div>
        )}
      </div>
    </section>
  );
}

const SKILL_COST_FORMATS = {
  runs: formatCount,
  tokens: formatTokens,
  tokensP90: formatTokens,
  output: formatTokens,
  activeMs: formatStretch,
  activeP90: formatStretch,
  agents: formatCount,
  tools: formatCount,
  resident: formatTokens,
};

const SKILL_COST_TITLE =
  'スキルを呼んでから、次の人の指示か次のスキル呼び出しまでのコスト。1 つの指示で続けて呼んだスキルは重ねて数えないので、ほかのスキルを呼ぶだけのスキルは軽く見える。本体の JSONL で呼んだ分だけで、サブエージェントの中で呼んだ分は入らない。サブエージェントは始まった時刻を含むスキルに丸ごと足す。見出しを押すとその列の大きい順';

// スキルの重さ。呼び出し 1 回ごとのコストの中央値・P90 をスキルごとに並べ、見出しで並べ替える
function SkillWeightTable({ samples, empty }) {
  const [sortKey, setSortKey] = useState('tokens');
  const rows = useMemo(() => skillWeightRows(samples, sortKey), [samples, sortKey]);
  const max = Math.max(0, ...rows.map((row) => row[sortKey]));
  const sortLabel = SKILL_WEIGHT_COLUMNS.find((column) => column.key === sortKey)?.label;
  return (
    <section className="analytics-block">
      <h3 title={SKILL_COST_TITLE}>
        スキルの重さ
        {rows.length > 0 && <span className="analytics-count"> {rows.length} 件</span>}
      </h3>
      <div className="analytics-note">
        {rows.length > 0 ? `呼び出し ${formatCount(samples.length)} 回 · 1 回あたりの中央値 · 棒は${sortLabel}` : ''}
      </div>
      <div className="analytics-skill-costs" role="table" aria-label="スキルの重さ">
        <div className="analytics-skill-cost head" role="row">
          <span role="columnheader">スキル</span>
          <span role="columnheader" aria-hidden="true" />
          {SKILL_WEIGHT_COLUMNS.map((column) => (
            <button
              key={column.key}
              type="button"
              role="columnheader"
              className={`analytics-skill-cost-sort${column.key === sortKey ? ' on' : ''}`}
              title={column.title}
              aria-sort={column.key === sortKey ? 'descending' : 'none'}
              onClick={() => setSortKey(column.key)}
            >
              {column.label}
            </button>
          ))}
        </div>
        {rows.length === 0 && <div className="analytics-empty">{empty}</div>}
        {rows.map((row) => (
          <div
            key={row.key}
            className="analytics-skill-cost"
            role="row"
            title={`${row.label}\n自分で呼んだ ${row.human} 回・Claude が呼んだ ${row.runs - row.human} 回\nトークン 計 ${formatTokens(row.totalTokens)} · 滞留 計 ${formatTokens(row.totalResident)}`}
          >
            <span className="analytics-skill-cost-name" role="cell">
              {row.label}
            </span>
            <span className="analytics-bar-track" role="cell">
              <span className="analytics-bar-fill" style={{ width: `${barRatio(row[sortKey], max) * 100}%` }} />
            </span>
            {SKILL_WEIGHT_COLUMNS.map((column) => (
              <span key={column.key} className="analytics-skill-cost-value" role="cell">
                {SKILL_COST_FORMATS[column.key](row[column.key])}
              </span>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

// note は見出しの下の 1 行。中身が無いときも高さは確保する
// 全件を並べ、溢れた分は枠の中でスクロールする（件数で下の要素を動かさない）。tall は項目の多いもの用で、件数も出す
function BarList({ title, hint, items, format, empty, note, rows, tall = false }) {
  const max = Math.max(0, ...items.map((item) => item.value));
  return (
    <section className={`analytics-block${tall ? ' tall' : ''}`}>
      <h3 title={hint}>
        {title}
        {tall && items.length > 0 && <span className="analytics-count"> {items.length} 件</span>}
      </h3>
      {note !== undefined && <div className="analytics-note">{note}</div>}
      <div className="analytics-bars" style={rows ? { height: rows * 22 } : undefined}>
        {items.length === 0 && <div className="analytics-empty">{empty}</div>}
        {items.map((item) => (
          <div key={item.key} className="analytics-bar-row" title={item.title}>
            <span className="analytics-bar-label">
              {item.color !== undefined && (
                <span
                  className={`analytics-dir-dot${item.color ? '' : ' none'}`}
                  style={item.color ? { background: item.color } : undefined}
                />
              )}
              {item.label}
            </span>
            <span className="analytics-bar-track">
              <span
                className={`analytics-bar-fill${item.parts ? ' parts' : ''}`}
                style={{
                  width: `${barRatio(item.value, max) * 100}%`,
                  ...(item.human === undefined ? {} : { background: splitBar(item.human, item.value) }),
                }}
              >
                {item.parts && <BusySegments parts={item.parts} />}
              </span>
            </span>
            <span className="analytics-bar-value">{format(item.value)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

// Analytics 画面。稼働の振り返りが主役。一番上のフォームで選んだ期間と使い方が、数字・内訳・長く走れた指示に効く
// （その場限りなので保存しない）。ヒートマップは今週までの 12 週で固定し、マスのクリックでその週を選べる。
// カレンダーは 1 週間ずつなので、期間の最後の週を出す
export default function AnalyticsView({
  analytics,
  analyticsLoading,
  onRequestAnalytics,
  calendar,
  calendarLoading,
  onRequestCalendar,
  sessionTurns,
  onRequestSessionTurns,
  sessionInsight,
  onRequestSessionInsight,
  sessions,
  runningSessions,
  sensitive,
  shareMode,
  onSelectTab,
  onAttachTmux,
  onOpenReadonly,
  dirColorOf,
  error,
  onDismissError,
}) {
  const [period, setPeriod] = useState(() => weeksPeriod(Date.now()));
  const [launch, setLaunch] = useState('all');
  const [selectedProject, setSelectedProject] = useState('');
  const [detailTarget, setDetailTarget] = useState(null);
  const closeDetail = useCallback(() => setDetailTarget(null), []);

  useEffect(() => {
    onRequestAnalytics();
  }, [onRequestAnalytics]);

  const weekStartMs = startOfWeek(Math.min(keyMs(period.to), Date.now()));
  const requestWeek = useCallback(
    () => onRequestCalendar({ fromMs: weekStartMs, toMs: shiftWeek(weekStartMs, 1) }),
    [onRequestCalendar, weekStartMs],
  );
  useEffect(() => {
    requestWeek();
  }, [requestWeek]);

  const refresh = () => {
    onRequestAnalytics();
    requestWeek();
  };

  // 共有モードではセンシティブ指定のセッションを出さない（タイトル・指示・パス・プロジェクト名が見えるため）
  const visibleSessions = useMemo(
    () => (shareMode ? splitSensitive(analytics?.sessions, sensitive).visible : analytics?.sessions),
    [analytics, shareMode, sensitive],
  );
  const projectNames = useMemo(() => projectOptions(visibleSessions), [visibleSessions]);
  const project = projectNames.includes(selectedProject) ? selectedProject : '';
  const slice = useMemo(() => ({ launch, project }), [launch, project]);

  const thisWeek = startOfWeek(Date.now());
  const rows = useMemo(
    // 週が変わったら（開いたまま月曜を迎えたら）作り直す
    () => buildWeekRows(analytics?.sessions, slice, thisWeek),
    [analytics, slice, thisWeek],
  );
  const current = useMemo(() => summarizePeriod(analytics?.sessions, slice, period), [analytics, slice, period]);
  const previous = useMemo(() => {
    const before = shiftPeriod(period, -1);
    return before && summarizePeriod(analytics?.sessions, slice, before);
  }, [analytics, slice, period]);

  const visibleCalendar = useMemo(() => {
    if (!calendar) return calendar;
    const shown = shareMode ? splitSensitive(calendar.sessions, sensitive).visible : calendar.sessions;
    return { ...calendar, sessions: shown.filter((session) => matchesSlice(session, slice)) };
  }, [calendar, shareMode, sensitive, slice]);

  const longTurns = useMemo(() => {
    const turns = longTurnsOf(analytics?.longTurns, period, slice);
    return shareMode ? splitSensitive(turns, sensitive).visible : turns;
  }, [analytics, period, shareMode, sensitive, slice]);
  const projects = useMemo(
    () =>
      projectBusy(visibleSessions, { period, slice, colorOf: dirColorOf }).map((item) => ({
        ...item,
        title: busyTitle(item),
      })),
    [visibleSessions, period, slice, dirColorOf],
  );
  // スキル名にはプロジェクトの名前が入ることがあるので、共有モードではセンシティブ指定のセッションの分を除く
  const skills = useMemo(
    () => skillRows((shareMode ? summarizePeriod(visibleSessions, slice, period) : current)?.skills),
    [visibleSessions, slice, period, shareMode, current],
  );
  // スキル名にはプロジェクトの名前が入ることがあるので、スキルの利用と同じく共有モードではセンシティブ指定の分を除く
  const skillCosts = useMemo(
    () => (shareMode ? summarizePeriod(visibleSessions, slice, period) : current)?.skillCosts ?? [],
    [visibleSessions, slice, period, shareMode, current],
  );
  // タイトル・プロジェクト名が出るので、共有モードではセンシティブ指定のセッションを除く
  const sessionList = useMemo(() => sessionRows(visibleSessions, { period, slice }), [visibleSessions, period, slice]);
  // サーバー名・ツール名にもプロジェクトの名前が入りうるので、スキルと同じく共有モードではセンシティブ指定の分を除く
  const mcp = useMemo(
    () => mcpRows((shareMode ? summarizePeriod(visibleSessions, slice, period) : current)?.mcp),
    [visibleSessions, slice, period, shareMode, current],
  );
  // スキル名にはプロジェクトの名前が入ることがあるので、スキルの利用と同じく共有モードではセンシティブ指定の分を除く
  const skillCost = useMemo(
    () =>
      skillCostRows(shareMode ? summarizePeriod(visibleSessions, slice, period) : current, analytics?.skillListings),
    [visibleSessions, slice, period, shareMode, current, analytics],
  );
  const stretches = STRETCH_LABELS.map((label, i) => ({ key: label, label, value: current?.buckets[i] ?? 0 }));
  const models = modelRows(current?.models);
  const oneWeek = periodDays(period) === 7;
  const busy = analyticsLoading || calendarLoading;
  const emptyText = (what) => (analytics ? `この期間に${what}はありません` : '集計中…');

  return (
    <div className="analytics-view">
      <div className="analytics-header">
        <h2>Analytics</h2>
        <button
          className={`activity-refresh${busy ? ' busy' : ''}`}
          onClick={refresh}
          disabled={busy}
          title={busy ? '集計中…（初回は数十秒かかります）' : fetchedAtLabel(analytics?.generatedAt)}
          aria-label="集計し直す"
        >
          <TbRefresh />
        </button>
      </div>

      {error && (
        <div className="home-error" role="alert">
          <span className="home-error-text">{error}</span>
          <button className="home-error-close" onClick={onDismissError} title="閉じる">
            ×
          </button>
        </div>
      )}

      <div className="analytics-slice">
        <PeriodForm period={period} onChange={setPeriod} first={analytics?.from} />
        <SliceBar
          launch={launch}
          onLaunch={setLaunch}
          project={project}
          onProject={setSelectedProject}
          projects={projectNames}
        />
      </div>

      <WeekHeatmap rows={rows} period={period} thisWeek={thisWeek} onSelect={setPeriod} />

      <div className="analytics-tiles">
        {TILES.map((tile) => (
          <div key={tile.key} className="analytics-tile" data-metric={tile.key} title={tile.title}>
            <span className="analytics-tile-label">{tile.label}</span>
            <span className="analytics-tile-value">{tile.format(current?.[tile.key])}</span>
            <span className="analytics-tile-prev">
              {oneWeek ? '前週' : '前の期間'} {tile.format(previous?.[tile.key])}
            </span>
          </div>
        ))}
      </div>

      <AutonomyTrend rows={rows} period={period} thisWeek={thisWeek} onSelect={setPeriod} />

      <CalendarView
        data={visibleCalendar}
        loading={calendarLoading}
        weekStartMs={weekStartMs}
        onOpenSession={setDetailTarget}
        dirColorOf={dirColorOf}
      />

      <div className="analytics-blocks">
        <BarList
          tall
          title="プロジェクト別の AI 稼働"
          hint={`${ACTIVE_TIME_TITLE}\n${BUSY_PARTS_TITLE}`}
          note={projects.length > 0 ? <BusyLegend items={projects} /> : ''}
          items={projects}
          format={formatDuration}
          empty={emptyText('記録')}
        />
        <BarList
          tall
          title="スキルの利用"
          hint="スキルごとの呼び出し回数。サブエージェントと claude -p の分も含み、/model などの組み込みコマンドは含まない"
          note={skills.length > 0 ? SKILL_LEGEND : ''}
          items={skills}
          format={formatCount}
          empty={emptyText('使ったスキル')}
        />
        <BarList
          tall
          title="MCP の利用"
          hint="MCP サーバーごとのツールの呼び出し回数。行にカーソルを置くとツール別の回数が出る。サブエージェントと claude -p の分も含む"
          note={mcp.length > 0 ? `計 ${formatCount(mcp.reduce((sum, item) => sum + item.value, 0))} 回` : ''}
          items={mcp}
          format={formatCount}
          empty={emptyText('使った MCP')}
        />
        <div className="analytics-stack">
          <BarList rows={5} title="1 指示の連続稼働" hint={STRETCH_TITLE} items={stretches} format={formatCount} />
          <BarList rows={6} title="モデル別のトークン" items={models} format={formatTokens} empty={emptyText('記録')} />
          <BarList
            rows={3}
            title="承認だけの返事"
            hint={APPROVAL_TITLE}
            note={approvalSummary(current?.approvalList, current?.turns)}
            items={approvalRows(current?.approvalList)}
            format={formatCount}
            empty={emptyText('承認だけの返事')}
          />
        </div>
      </div>

      <SkillCostTable data={skillCost} empty={emptyText('一覧に載ったスキル')} />
      <SkillWeightTable samples={skillCosts} empty={emptyText('呼んだスキル')} />

      <SessionList
        rows={sessionList}
        empty={emptyText('記録')}
        onOpen={(row) =>
          setDetailTarget({
            sessionId: row.sessionId,
            projectDir: row.projectDir,
            cwd: row.cwd,
            title: row.title,
            tab: 'subagents',
          })
        }
      />

      {/* タイトル・プロジェクト名・スキル名が出るので、共有モードではセンシティブ指定のセッションを除く */}
      <LongRunTraits
        sessions={visibleSessions}
        period={period}
        slice={slice}
        loaded={!!analytics}
        onOpen={(target) => setDetailTarget({ ...target, tab: 'context' })}
      />

      <section className="analytics-block">
        <h3 title={`${STRETCH_TITLE}\n${periodDays(period) > 7 ? '長い順' : '新しい順'}`}>
          長く走れた指示（15 分以上）
          {longTurns.length > 0 && <span className="analytics-count"> {longTurns.length} 件</span>}
        </h3>
        {longTurns.length === 0 && <div className="analytics-empty">{emptyText('15 分以上走れた指示')}</div>}
        {longTurns.map((turn) => (
          <button
            key={`${turn.sessionId}:${turn.startMs}`}
            type="button"
            className="analytics-turn"
            onClick={() =>
              setDetailTarget({
                sessionId: turn.sessionId,
                projectDir: turn.projectDir,
                cwd: turn.cwd,
                title: turn.title || turn.prompt,
                startMs: turn.startMs,
              })
            }
            title={[turn.title, turn.prompt].filter(Boolean).join('\n')}
          >
            <span className="analytics-turn-at">{formatStartedAt(turn.startMs)}</span>
            <span className="analytics-turn-duration">{formatStretch(turn.activeMs)}</span>
            <span className="analytics-turn-project">{projectLabel(turn)}</span>
            <span className="analytics-turn-title">{turn.title}</span>
            <span className="analytics-turn-prompt">{turn.prompt}</span>
          </button>
        ))}
      </section>

      {/* 開いたまま共有モードにしたときも、センシティブ指定のものは隠す */}
      {detailTarget && !(shareMode && isSensitive(sensitive, detailTarget.sessionId)) && (
        <SessionDetailDrawer
          target={detailTarget}
          data={sessionTurns}
          onRequest={onRequestSessionTurns}
          insight={sessionInsight}
          onRequestInsight={onRequestSessionInsight}
          onOpen={(target) => {
            setDetailTarget(null);
            openSessionTarget(target, { sessions, runningSessions, onSelectTab, onAttachTmux, onOpenReadonly });
          }}
          onClose={closeDetail}
        />
      )}
    </div>
  );
}
