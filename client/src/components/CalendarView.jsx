import { useEffect, useMemo, useRef, useState } from 'react';
import {
  APPROVALS_TITLE,
  BUSY_TITLE,
  COLOR_MODES,
  DAY_MS,
  PHASES,
  buildCalendarDays,
  buildLegend,
  dailyApprovals,
  dailyBusyMs,
  densityLevel,
  earliestOffsetMs,
  formatApprovals,
  formatBusy,
  formatDayHeader,
  formatHours,
  formatWeekRange,
  phaseOf,
  phaseTotals,
  segmentTooltip,
} from '../utils/calendar.js';
import './CalendarView.css';

const COLOR_MODE_KEY = 'homeCalendarColor';
const OPEN_KEY = 'analyticsCalendarOpen';

function loadColorMode() {
  try {
    const saved = localStorage.getItem(COLOR_MODE_KEY);
    return COLOR_MODES.some((m) => m.key === saved) ? saved : 'project';
  } catch {
    return 'project';
  }
}

function loadOpen() {
  try {
    return localStorage.getItem(OPEN_KEY) !== '0';
  } catch {
    return true;
  }
}

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const pct = (ms) => `${(ms / DAY_MS) * 100}%`;

// 週間カレンダー（Analytics 画面）。表示する週は親が持つ。縦軸が時刻、横軸が曜日で、セッションの活動区間を帯で並べる。
// 帯は 20 分以上の空きで切れるので、止まっていた区間は空白として見える。
// 帯の左端は 10 分枠ごとの発言量の濃淡。重なったセッションは横に並べる（並行作業）。
// 色はプロジェクトごと（サイドバーのディレクトリ色 = dirColorOf と同じ。グループが無ければ中立色）か、
// 10 分枠ごとの「調査 / 実装 / 対話」かを切り替えられる。
export default function CalendarView({ data, loading, weekStartMs, onOpenSession, dirColorOf, now = Date.now() }) {
  const scrollRef = useRef(null);
  const scrolledWeekRef = useRef(null);
  const [colorMode, setColorMode] = useState(loadColorMode);
  const [open, setOpen] = useState(loadOpen);
  const isPhase = colorMode === 'phase';

  useEffect(() => {
    try {
      localStorage.setItem(COLOR_MODE_KEY, colorMode);
      localStorage.setItem(OPEN_KEY, open ? '1' : '0');
    } catch {
      // 保存できなくても表示は変わらない
    }
  }, [colorMode, open]);

  // 応答が今の週のものでなければ描かない（週送りを連打したときの取り違え防止）
  const current = data && data.fromMs === weekStartMs ? data : null;
  const slotMs = current?.slotMs || 600000;
  const sessions = useMemo(() => current?.sessions || [], [current]);
  const days = useMemo(
    () => buildCalendarDays(sessions, { weekStartMs, slotMs, colorOf: dirColorOf }),
    [sessions, weekStartMs, slotMs, dirColorOf],
  );
  const legend = useMemo(() => buildLegend(sessions, dirColorOf), [sessions, dirColorOf]);
  const totals = useMemo(() => phaseTotals(days, slotMs), [days, slotMs]);
  const busyByDay = useMemo(() => dailyBusyMs(sessions, { weekStartMs, slotMs }), [sessions, weekStartMs, slotMs]);
  const busyWeek = busyByDay.reduce((sum, ms) => sum + ms, 0);
  const approvalsByDay = useMemo(
    () => dailyApprovals(sessions, { weekStartMs, slotMs }),
    [sessions, weekStartMs, slotMs],
  );
  const approvalsWeek = approvalsByDay.reduce((sum, n) => sum + n, 0);

  // 週を開いたら一番早い活動の少し上までスクロールする（更新では動かさない）
  useEffect(() => {
    const el = scrollRef.current;
    // 畳むと枠ごと消えるので、次に開いたときにもう一度合わせる
    if (!open) scrolledWeekRef.current = null;
    if (!el || !current || scrolledWeekRef.current === weekStartMs) return;
    scrolledWeekRef.current = weekStartMs;
    const earliest = earliestOffsetMs(days);
    const offset = earliest === null ? 8 * 60 * 60 * 1000 : Math.max(0, earliest - 30 * 60 * 1000);
    el.scrollTop = (offset / DAY_MS) * el.scrollHeight;
  }, [current, days, weekStartMs, open]);

  return (
    <div className="cal">
      <div className="cal-toolbar">
        <button
          type="button"
          className="activity-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title={open ? '畳む' : '開く'}
        >
          <span className="activity-caret">{open ? '▾' : '▸'}</span>
          カレンダー
        </button>
        <span className="cal-week" title="カレンダーは 1 週間ずつ。期間が 1 週間より長いときは最後の週を出す">
          {formatWeekRange(weekStartMs)}
        </span>
        <span className="cal-count">{loading && !current ? '集計中…' : `${sessions.length} セッション`}</span>
        {/* 未取得の間も同じ幅・高さで場所を取っておく（取得後に周りを押し動かさない） */}
        <span className="cal-busy-week" title={BUSY_TITLE}>
          AI 稼働 {current ? formatBusy(busyWeek) : '—'}
        </span>
        {current && approvalsWeek > 0 && (
          <span className="cal-approvals" title={APPROVALS_TITLE}>
            · {formatApprovals(approvalsWeek)}
          </span>
        )}
        <div className="cal-color-modes" style={open ? undefined : { visibility: 'hidden' }}>
          {COLOR_MODES.map((mode) => (
            <button
              key={mode.key}
              className={`cal-color-mode ${colorMode === mode.key ? 'active' : ''}`}
              onClick={() => setColorMode(mode.key)}
              title={mode.title}
            >
              {mode.label}
            </button>
          ))}
        </div>
      </div>

      {open && (
        <>
          {isPhase ? (
            <div className="cal-legend">
              {Object.entries(PHASES).map(([phase, info]) => (
                <span key={phase} className="cal-legend-item" title={info.title}>
                  <span className={`cal-swatch phase-${phase}`} />
                  {info.label} {formatHours(totals[phase])}
                </span>
              ))}
            </div>
          ) : (
            /* 未取得の間も 1 行分の高さを確保する（届いたときに下を押し動かさない） */
            <div className="cal-legend">
              {legend.map((item) => (
                <span key={item.project} className="cal-legend-item">
                  <span
                    className={`cal-swatch dir${item.color ? '' : ' none'}`}
                    style={item.color ? { background: item.color } : undefined}
                  />
                  {item.project} {item.count}
                </span>
              ))}
            </div>
          )}

          <div className="cal-head">
            <span />
            {days.map((day, d) => (
              <span
                key={day.dayStartMs}
                className={`cal-day-label ${now >= day.dayStartMs && now < day.dayEndMs ? 'today' : ''}`}
              >
                <span className="cal-day-name">{formatDayHeader(day.dayStartMs)}</span>
                {/* AI 稼働時間。値が無い（未取得・0）ときも同じ高さの行を確保する */}
                {/* 人の許可回数は 0 なら出さず、同じ行に並べる（行の高さは変えない） */}
                <span className="cal-day-busy">
                  <span title={BUSY_TITLE}>{current ? formatBusy(busyByDay[d]) : '\u00a0'}</span>
                  {current && approvalsByDay[d] > 0 && (
                    <span className="cal-approvals" title={APPROVALS_TITLE}>
                      {' '}
                      · {formatApprovals(approvalsByDay[d])}
                    </span>
                  )}
                </span>
              </span>
            ))}
          </div>

          <div className="cal-scroll" ref={scrollRef}>
            <div className="cal-grid">
              <div className="cal-hours">
                {HOURS.map((h) => (
                  <span key={h} className="cal-hour" style={{ top: pct(h * 3600000) }}>
                    {h === 0 ? '' : `${h}:00`}
                  </span>
                ))}
              </div>
              {days.map((day) => {
                const isToday = now >= day.dayStartMs && now < day.dayEndMs;
                // DST の日は 23/25 時間になるが、縦軸は 24 時間固定で描く（ずれは 1 時間以内）
                return (
                  <div key={day.dayStartMs} className={`cal-day ${isToday ? 'today' : ''}`}>
                    {day.segments.map((seg) => {
                      const duration = seg.endMs - seg.startMs;
                      return (
                        <button
                          key={seg.key}
                          type="button"
                          tabIndex={-1}
                          className={`cal-seg ${isPhase ? 'phase' : ''}`}
                          style={{
                            // 調査 / 実装の色分けと、サイドバーにグループの無いプロジェクトは
                            // プロジェクト色を使わない（CSS 側の中立色にする）
                            ...(isPhase || !seg.color ? {} : { '--seg-color': seg.color, '--seg-mix': '85%' }),
                            top: pct(seg.startMs - day.dayStartMs),
                            height: pct(duration),
                            // 隣の帯と接しないよう左右 1px ずつ縮める
                            left: `calc(${(seg.lane / seg.lanes) * 100}% + 1px)`,
                            width: `calc(${100 / seg.lanes}% - 2px)`,
                          }}
                          title={segmentTooltip(seg)}
                          onClick={() => onOpenSession?.(seg)}
                        >
                          {/* 調査 / 実装の色分けは枠ごとに塗る（帯の中の空き枠は塗らない） */}
                          {isPhase &&
                            seg.slots.map((slot) => (
                              <span
                                key={`p${slot.startMs}`}
                                className={`cal-phase phase-${phaseOf(slot)}`}
                                style={{
                                  top: `${((slot.startMs - seg.startMs) / duration) * 100}%`,
                                  height: `${(slotMs / duration) * 100}%`,
                                }}
                              />
                            ))}
                          {seg.slots.map((slot) => {
                            const level = densityLevel(slot.prompts);
                            if (level === 0) return null;
                            return (
                              <span
                                key={slot.startMs}
                                className={`cal-density level-${level}`}
                                style={{
                                  top: `${((slot.startMs - seg.startMs) / duration) * 100}%`,
                                  height: `${(slotMs / duration) * 100}%`,
                                }}
                              />
                            );
                          })}
                        </button>
                      );
                    })}
                    {isToday && <div className="cal-now" style={{ top: pct(now - day.dayStartMs) }} />}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
