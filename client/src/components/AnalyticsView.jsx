import { useCallback, useEffect, useMemo, useState } from 'react';
import { TbRefresh } from 'react-icons/tb';
import {
  APPROVAL_TITLE,
  approvalRows,
  approvalSummary,
  skillRows,
  STRETCH_LABELS,
  LAUNCHES,
  STRETCH_TITLE,
  matchesSlice,
  projectOptions,
  summarizeWeeks,
  weekHeatLevel,
  buildWeekRows,
  dateKey,
  formatShare,
  formatStartedAt,
  formatStretch,
  longTurnsOf,
  mergeWeeks,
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

const ACTIVE = { key: 'activeMs', label: 'AI 稼働', format: orDash(formatDuration), title: ACTIVE_TIME_TITLE };
const PRS = {
  key: 'prs',
  label: 'PR',
  format: orDash(formatCount),
  title: 'セッションに出てきた PR の数（同じ PR は最初の週に 1 回）',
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

// 選んだ週の数字。前の週の値を添える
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
function WeekHeatmap({ rows, weekStartMs, thisWeek, onSelectWeek }) {
  const selected = (row) => (row.startMs === weekStartMs ? ' selected' : '');
  return (
    <div className="analytics-heat">
      <div className="analytics-heat-row">
        <span />
        {rows.map((row) => (
          <span key={row.key} className={`analytics-heat-week${selected(row)}`}>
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
                onClick={() => onSelectWeek(row.startMs)}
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

// 使い方の絞り込み。選択肢が届いても動かないよう、プルダウンの幅は固定する
function SliceBar({ launch, onLaunch, project, onProject, projects }) {
  return (
    <div className="analytics-slice">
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
    </div>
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
            <span className="analytics-bar-label">{item.label}</span>
            <span className="analytics-bar-track">
              <span
                className="analytics-bar-fill"
                style={{
                  width: `${barRatio(item.value, max) * 100}%`,
                  ...(item.color ? { background: item.color } : {}),
                  ...(item.human === undefined ? {} : { background: splitBar(item.human, item.value) }),
                }}
              />
            </span>
            <span className="analytics-bar-value">{format(item.value)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

// Analytics 画面。稼働の振り返りが主役で、見る週を 1 つ選ぶと数字・カレンダー・内訳がその週に揃う。
// 週はヒートマップのマスのクリックか、見出しの ◀ ▶ で選ぶ。使い方の絞り込みは全部の表示に効く
// （どちらもその場限りなので保存しない）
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
  const [launch, setLaunch] = useState('all');
  const [selectedProject, setSelectedProject] = useState('');
  // 下の内訳だけ、選んだ週の代わりに残っているログ全部で集計する
  const [allTime, setAllTime] = useState(false);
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

  // 共有モードではセンシティブ指定のセッションを出さない（タイトル・指示・パス・プロジェクト名が見えるため）
  const visibleSessions = useMemo(
    () => (shareMode ? splitSensitive(analytics?.sessions, sensitive).visible : analytics?.sessions),
    [analytics, shareMode, sensitive],
  );
  const projectNames = useMemo(() => projectOptions(visibleSessions), [visibleSessions]);
  const project = projectNames.includes(selectedProject) ? selectedProject : '';
  const slice = useMemo(() => ({ launch, project }), [launch, project]);
  const sliced = launch !== 'all' || project !== '';
  const weeks = useMemo(() => summarizeWeeks(analytics, slice), [analytics, slice]);

  const thisWeek = startOfWeek(Date.now());
  const rows = useMemo(
    // 週が変わったら（開いたまま月曜を迎えたら）作り直す
    () => buildWeekRows({ heatmapDays: heatmap?.days, weeks, sliced, now: thisWeek }),
    [heatmap, weeks, sliced, thisWeek],
  );
  // 選んだ週と前の週。ヒートマップに並ぶ 12 週より前の週も選べる
  const [previous, current] = useMemo(
    () => buildWeekRows({ heatmapDays: heatmap?.days, weeks, sliced, now: weekStartMs, count: 2 }),
    [heatmap, weeks, sliced, weekStartMs],
  );

  const visibleCalendar = useMemo(() => {
    if (!calendar) return calendar;
    const shown = shareMode ? splitSensitive(calendar.sessions, sensitive).visible : calendar.sessions;
    return { ...calendar, sessions: shown.filter((session) => matchesSlice(session, slice)) };
  }, [calendar, shareMode, sensitive, slice]);

  // 下の内訳。期間は選んだ週か全期間
  const weekKey = dateKey(weekStartMs);
  const longTurns = useMemo(() => {
    const turns = longTurnsOf(analytics?.longTurns, allTime ? null : weekStartMs, slice);
    return shareMode ? splitSensitive(turns, sensitive).visible : turns;
  }, [analytics, allTime, weekStartMs, shareMode, sensitive, slice]);
  const projects = useMemo(
    () => projectBusy(visibleSessions, { week: allTime ? null : weekKey, slice, colorOf: dirColorOf }),
    [visibleSessions, allTime, weekKey, slice, dirColorOf],
  );
  const inPeriod = useMemo(
    () => (list) => mergeWeeks(allTime ? list : list.filter((week) => week.from === weekKey)),
    [allTime, weekKey],
  );
  const period = useMemo(() => inPeriod(weeks), [inPeriod, weeks]);
  // スキル名にはプロジェクトの名前が入ることがあるので、共有モードではセンシティブ指定のセッションの分を除く
  const skills = useMemo(() => {
    const shown = shareMode && analytics ? summarizeWeeks({ ...analytics, sessions: visibleSessions }, slice) : weeks;
    return skillRows(inPeriod(shown).skills);
  }, [analytics, visibleSessions, weeks, slice, shareMode, inPeriod]);
  const stretches = period.buckets.map((value, i) => ({ key: STRETCH_LABELS[i], label: STRETCH_LABELS[i], value }));
  const models = modelRows(period.models);
  const busy = analyticsLoading || heatmapLoading || calendarLoading;
  const emptyText = (what) => (analytics ? `${allTime ? '' : 'この週に'}${what}はありません` : '集計中…');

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

      <SliceBar
        launch={launch}
        onLaunch={setLaunch}
        project={project}
        onProject={setSelectedProject}
        projects={projectNames}
      />

      <WeekHeatmap rows={rows} weekStartMs={weekStartMs} thisWeek={thisWeek} onSelectWeek={setWeekStartMs} />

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

      <div className="analytics-period">
        <div className="activity-segmented" role="group" aria-label="内訳の期間">
          {[false, true].map((all) => (
            <button
              key={String(all)}
              type="button"
              className={`activity-segment${allTime === all ? ' active' : ''}`}
              aria-pressed={allTime === all}
              title={all ? '残っているログ全部で集計する' : '選んだ週だけで集計する'}
              onClick={() => setAllTime(all)}
            >
              {all ? '全期間' : 'この週'}
            </button>
          ))}
        </div>
        <span className="analytics-count">
          {allTime ? analytics && `${analytics.weeks[0].replaceAll('-', '/')} の週から` : formatWeekRange(weekStartMs)}
        </span>
      </div>

      <div className="analytics-blocks">
        <BarList
          tall
          title="プロジェクト別の AI 稼働"
          hint={ACTIVE_TIME_TITLE}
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
        <div className="analytics-stack">
          <BarList rows={5} title="1 指示の連続稼働" hint={STRETCH_TITLE} items={stretches} format={formatCount} />
          <BarList rows={6} title="モデル別のトークン" items={models} format={formatTokens} empty={emptyText('記録')} />
          <BarList
            rows={3}
            title="承認だけの返事"
            hint={APPROVAL_TITLE}
            note={approvalSummary(period.approvalList, period.turns)}
            items={approvalRows(period.approvalList)}
            format={formatCount}
            empty={emptyText('承認だけの返事')}
          />
        </div>
      </div>

      <section className="analytics-block">
        <h3 title={`${STRETCH_TITLE}\n${allTime ? '長い順' : '新しい順'}`}>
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
                title: turn.prompt,
                startMs: turn.startMs,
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
