import { useCallback, useEffect, useMemo, useState } from 'react';
import { TbRefresh } from 'react-icons/tb';
import {
  STRETCH_LABELS,
  STRETCH_TITLE,
  buildWeekRows,
  formatShare,
  formatStartedAt,
  formatStretch,
  longTurnsOf,
  modelRows,
  projectBusy,
  projectLabel,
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
import SessionDetailDrawer from './SessionDetailDrawer.jsx';
import './AnalyticsView.css';

const orDash = (format) => (value) => (value === null || value === undefined ? '—' : format(value));

// 12 週の推移に並べる指標
const TRENDS = [
  { key: 'activeMs', label: 'AI 稼働', format: orDash(formatDuration), title: ACTIVE_TIME_TITLE },
  {
    key: 'longTurns',
    label: '15 分以上',
    format: orDash(formatCount),
    title: `15 分以上動き続けた指示の数\n${STRETCH_TITLE}`,
  },
  {
    key: 'prs',
    label: 'PR',
    format: orDash(formatCount),
    title: 'セッションに出てきた PR の数（同じ PR は最初の週に 1 回）',
  },
  {
    key: 'tokens',
    label: 'トークン',
    format: orDash(formatTokens),
    title: 'キャッシュの読み書きを含む合計。advisor は含まない',
  },
];

// 選んだ週の数字。前の週の値を添える
const TILES = [
  TRENDS[0],
  {
    key: 'longShare',
    label: '15 分以上走れた指示',
    format: formatShare,
    title: `対話の指示のうち、15 分以上動き続けたものの割合\n${STRETCH_TITLE}`,
  },
  { key: 'medianMs', label: '1 指示の連続稼働', format: formatStretch, title: `中央値\n${STRETCH_TITLE}` },
  { key: 'turns', label: '指示', format: orDash(formatCount), title: '対話で出した指示の数（claude -p は含めない）' },
  { key: 'headlessTurns', label: 'claude -p', format: orDash(formatCount), title: '定期実行などの非対話で動いた回数' },
  TRENDS[2],
  {
    key: 'commits',
    label: 'コミット',
    format: orDash(formatCount),
    title: '成功した git commit の数（--amend は除く）',
  },
  TRENDS[3],
];

function TrendRows({ rows, weekStartMs, onSelectWeek }) {
  return (
    <div className="analytics-trends">
      {TRENDS.map((trend) => {
        const max = Math.max(0, ...rows.map((row) => row[trend.key] || 0));
        return (
          <div key={trend.key} className="analytics-trend-row" data-metric={trend.key}>
            <span className="analytics-trend-label" title={trend.title}>
              {trend.label}
            </span>
            {rows.map((row) => (
              <button
                key={row.key}
                type="button"
                tabIndex={-1}
                className={`analytics-trend-slot${row.startMs === weekStartMs ? ' selected' : ''}`}
                title={`${formatWeekRange(row.startMs)}\n${trend.label} ${trend.format(row[trend.key])}`}
                onClick={() => onSelectWeek(row.startMs)}
              >
                <span className="analytics-trend-value">{trend.format(row[trend.key])}</span>
                <span className="analytics-trend-track">
                  <span
                    className="analytics-trend-bar"
                    style={{ height: `${barRatio(row[trend.key] || 0, max) * 100}%` }}
                  />
                </span>
              </button>
            ))}
          </div>
        );
      })}
      <div className="analytics-trend-row">
        <span />
        {rows.map((row) => (
          <span key={row.key} className={`analytics-trend-week${row.startMs === weekStartMs ? ' selected' : ''}`}>
            {formatStartedAt(row.startMs).split(' ')[0]}
          </span>
        ))}
      </div>
    </div>
  );
}

function BarList({ title, hint, items, format, empty }) {
  const max = Math.max(0, ...items.map((item) => item.value));
  return (
    <section className="analytics-block">
      <h3 title={hint}>{title}</h3>
      {items.length === 0 && <div className="analytics-empty">{empty}</div>}
      {items.map((item) => (
        <div key={item.key} className="analytics-bar-row" title={item.title}>
          <span className="analytics-bar-label">{item.label}</span>
          <span className="analytics-bar-track">
            <span
              className="analytics-bar-fill"
              style={{
                width: `${barRatio(item.value, max) * 100}%`,
                ...(item.color ? { background: item.color } : {}),
              }}
            />
          </span>
          <span className="analytics-bar-value">{format(item.value)}</span>
        </div>
      ))}
    </section>
  );
}

// Analytics 画面。稼働の振り返りが主役で、見る週を 1 つ選ぶと数字・カレンダー・内訳がその週に揃う。
// 週は推移の棒のクリックか、見出しの ◀ ▶ で選ぶ（その場限りなので保存しない）
export default function AnalyticsView({
  analytics,
  analyticsLoading,
  onRequestAnalytics,
  heatmap,
  heatmapLoading,
  onRefreshHeatmap,
  calendar,
  calendarLoading,
  onRequestCalendar,
  sessionTurns,
  onRequestSessionTurns,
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
  const [weekStartMs, setWeekStartMs] = useState(() => startOfWeek(Date.now()));
  const [detailTarget, setDetailTarget] = useState(null);
  const closeDetail = useCallback(() => setDetailTarget(null), []);

  useEffect(() => {
    onRequestAnalytics();
  }, [onRequestAnalytics]);

  const requestWeek = useCallback(
    () => onRequestCalendar({ fromMs: weekStartMs, toMs: shiftWeek(weekStartMs, 1) }),
    [onRequestCalendar, weekStartMs],
  );
  useEffect(() => {
    requestWeek();
  }, [requestWeek]);

  const refresh = () => {
    onRequestAnalytics();
    onRefreshHeatmap();
    requestWeek();
  };

  const thisWeek = startOfWeek(Date.now());
  const rows = useMemo(
    // 週が変わったら（開いたまま月曜を迎えたら）作り直す
    () => buildWeekRows({ heatmapDays: heatmap?.days, weeks: analytics?.weeks, now: thisWeek }),
    [heatmap, analytics, thisWeek],
  );
  // 選んだ週と前の週。推移の範囲（12 週）より前の週でも、ヒートマップにある値（稼働・トークン）は出す
  const [previous, current] = useMemo(
    () => buildWeekRows({ heatmapDays: heatmap?.days, weeks: analytics?.weeks, now: weekStartMs, count: 2 }),
    [heatmap, analytics, weekStartMs],
  );
  const beforeRange = weekStartMs < rows[0].startMs;

  // 共有モードではセンシティブ指定のセッションを出さない（タイトル・指示・パスが見えるため）
  const visibleCalendar = useMemo(
    () =>
      shareMode && calendar
        ? { ...calendar, sessions: splitSensitive(calendar.sessions, sensitive).visible }
        : calendar,
    [calendar, shareMode, sensitive],
  );
  const longTurns = useMemo(() => {
    const turns = longTurnsOf(analytics?.longTurns, weekStartMs);
    return shareMode ? splitSensitive(turns, sensitive).visible : turns;
  }, [analytics, weekStartMs, shareMode, sensitive]);

  const weekCalendar = visibleCalendar?.fromMs === weekStartMs ? visibleCalendar : null;
  const projects = useMemo(
    () =>
      projectBusy(weekCalendar?.sessions, { weekStartMs, slotMs: weekCalendar?.slotMs || 600000, colorOf: dirColorOf }),
    [weekCalendar, weekStartMs, dirColorOf],
  );
  const stretches = (current.buckets || []).map((value, i) => ({
    key: STRETCH_LABELS[i],
    label: STRETCH_LABELS[i],
    value,
  }));
  const models = modelRows(current.models);
  const busy = analyticsLoading || heatmapLoading || calendarLoading;
  const emptyText = (loaded) => (loaded ? 'この週の記録はありません' : '集計中…');
  const rangeEmptyText = beforeRange ? `直近 ${rows.length} 週より前は集計していません` : emptyText(analytics);

  return (
    <div className="analytics-view">
      <div className="analytics-header">
        <h2>Analytics</h2>
        <div className="analytics-week-nav">
          <button className="cal-nav" onClick={() => setWeekStartMs(thisWeek)} disabled={weekStartMs === thisWeek}>
            今週
          </button>
          <button
            className="cal-nav"
            onClick={() => setWeekStartMs((ms) => shiftWeek(ms, -1))}
            title="前の週"
            aria-label="前の週"
          >
            ◀
          </button>
          <button
            className="cal-nav"
            onClick={() => setWeekStartMs((ms) => shiftWeek(ms, 1))}
            disabled={weekStartMs >= thisWeek}
            title="次の週"
            aria-label="次の週"
          >
            ▶
          </button>
          <span className="analytics-range">{formatWeekRange(weekStartMs)}</span>
        </div>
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

      <TrendRows rows={rows} weekStartMs={weekStartMs} onSelectWeek={setWeekStartMs} />

      <div className="analytics-tiles">
        {TILES.map((tile) => (
          <div key={tile.key} className="analytics-tile" data-metric={tile.key} title={tile.title}>
            <span className="analytics-tile-label">{tile.label}</span>
            <span className="analytics-tile-value">{tile.format(current[tile.key])}</span>
            <span className="analytics-tile-prev">前週 {tile.format(previous[tile.key])}</span>
          </div>
        ))}
      </div>

      <CalendarView
        data={visibleCalendar}
        loading={calendarLoading}
        weekStartMs={weekStartMs}
        onOpenSession={setDetailTarget}
        dirColorOf={dirColorOf}
      />

      <div className="analytics-blocks">
        <BarList
          title="プロジェクト別の AI 稼働"
          hint={ACTIVE_TIME_TITLE}
          items={projects}
          format={formatDuration}
          empty={emptyText(weekCalendar)}
        />
        <BarList
          title="1 指示の連続稼働"
          hint={STRETCH_TITLE}
          items={stretches}
          format={formatCount}
          empty={rangeEmptyText}
        />
        <BarList title="モデル別のトークン" items={models} format={formatTokens} empty={rangeEmptyText} />
      </div>

      <section className="analytics-block">
        <h3 title={STRETCH_TITLE}>長く走れた指示（15 分以上）</h3>
        {longTurns.length === 0 && (
          <div className="analytics-empty">
            {beforeRange || !analytics ? rangeEmptyText : 'この週に 15 分以上走れた指示はありません'}
          </div>
        )}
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
                title: turn.prompt,
              })
            }
            title={turn.prompt}
          >
            <span className="analytics-turn-at">{formatStartedAt(turn.startMs)}</span>
            <span className="analytics-turn-duration">{formatStretch(turn.activeMs)}</span>
            <span className="analytics-turn-project">{projectLabel(turn)}</span>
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
