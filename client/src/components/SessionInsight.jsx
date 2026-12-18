import { contextColorFor, contextPercent, formatTokens } from '../utils/contextUsage.js';
import { shortModelName } from '../utils/modelLabel.js';
import { useMemo } from 'react';
import {
  agentTokenTotal,
  agentTypeSeries,
  breakdownSeries,
  agentToolSummary,
  breakdownTitle,
  formatClock,
  formatSpan,
  launchModeLabel,
  nestDepth,
  timelineBar,
  timelineScale,
  trendPoints,
} from '../utils/sessionInsight.js';

// セッション詳細の「サブエージェント」タブ。上にいつからいつまで動いたかのタイムライン、下に種別・モデル・
// 応答の回数・コンテキストの平均を並べる。データは session_insight（server/session-insight.js）
export function SubagentPanel({ insight }) {
  const { subagents } = insight;
  const scale = useMemo(() => timelineScale(subagents), [subagents]);
  const byId = useMemo(() => new Map(subagents.map((agent) => [agent.agentId, agent])), [subagents]);
  // 種別ごとの色（タイムラインの棒と一覧の印で同じ色）
  const seriesOf = useMemo(() => agentTypeSeries(subagents), [subagents]);
  const seriesClass = (agent) => `series-${seriesOf.get(agent.agentType || 'agent')}`;
  // 入れ子の子は、親の種別・内容を title に出し、種別の前に深さぶん「↳」を付ける
  const nestOf = (agent) => {
    const depth = nestDepth(agent, byId);
    const parent = byId.get(agent.parentAgentId);
    return {
      prefix: depth > 0 ? `${'　'.repeat(depth - 1)}↳ ` : '',
      title: parent ? `\n${parent.agentType || 'agent'}（${parent.description}）から起動` : '',
    };
  };
  if (subagents.length === 0) return <p className="session-detail-empty">サブエージェントを使っていません</p>;
  return (
    <div className="insight-section">
      <div className="insight-timeline" role="list" aria-label="サブエージェントのタイムライン">
        <div className="insight-timeline-axis">
          <span>{formatClock(scale?.startMs)}</span>
          <span>色: 種別 · 塗り: フォアグラウンド / 枠: バックグラウンド</span>
          <span>{formatClock(scale?.endMs, scale?.startMs)}</span>
        </div>
        {subagents.map((agent) => {
          const bar = timelineBar(agent, scale);
          return (
            <div
              key={agent.agentId}
              className="insight-timeline-row"
              role="listitem"
              title={`${agent.description || agent.agentType}\n${formatClock(agent.startMs)} 〜 ${formatClock(agent.endMs, agent.startMs)}（${agent.startMs === null ? '—' : formatSpan(agent.endMs - agent.startMs)}・${launchModeLabel(agent.background)}）${nestOf(agent).title}`}
            >
              <span className="insight-timeline-label">
                <span
                  className={`insight-status${agent.status === 'running' ? ' running' : ''}`}
                  title={agent.status === 'running' ? '実行中' : '完了'}
                />
                {nestOf(agent).prefix}
                {agent.agentType || 'agent'}
              </span>
              <span className="insight-timeline-track">
                {scale?.breaks.map((item) => (
                  <span
                    key={item.fromMs}
                    className="insight-timeline-break"
                    style={{ left: `${item.pct}%` }}
                    title={`${formatClock(item.fromMs)} 〜 ${formatClock(item.toMs, item.fromMs)} は動いていないので詰めている`}
                  />
                ))}
                {bar && (
                  <span
                    className={`insight-timeline-bar ${seriesClass(agent)}${agent.background === true ? ' background' : ''}`}
                    style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                  />
                )}
              </span>
            </div>
          );
        })}
      </div>
      <div className="insight-agents" role="list">
        {subagents.map((agent) => {
          const nest = nestOf(agent);
          const tools = agentToolSummary(agent.tools, agent.toolErrors);
          const { tokens } = agent;
          return (
            <div key={agent.agentId} className="insight-agent" role="listitem">
              <div className="insight-agent-head">
                <span
                  className={`insight-status${agent.status === 'running' ? ' running' : ''}`}
                  title={agent.status === 'running' ? '実行中' : '完了'}
                />
                <span className="insight-agent-type" title={`${agent.agentType || 'agent'}${nest.title}`}>
                  {nest.prefix}
                  <span className={`insight-swatch ${seriesClass(agent)}`} />
                  {agent.agentType || 'agent'}
                </span>
                <span className="insight-agent-desc" title={agent.description}>
                  {agent.description}
                </span>
                <span className="insight-agent-span">
                  {agent.startMs === null ? '—' : formatSpan(agent.endMs - agent.startMs)}
                </span>
              </div>
              <div className="insight-agent-meta">
                <span title={agent.model}>{shortModelName(agent.model) || agent.model || '—'}</span>
                <span title="API に応答を求めた回数（ツールを呼ぶたびに 1 回増える）">応答 {agent.turns}</span>
                <span title={tools.title}>
                  ツール {tools.total}
                  {agent.toolErrors > 0 && <span className="insight-tool-errors">（失敗 {agent.toolErrors}）</span>}
                </span>
                <span
                  title={`入力 ${formatTokens(tokens.input)}\nキャッシュ読み込み ${formatTokens(tokens.cacheRead)}\nキャッシュ書き込み ${formatTokens(tokens.cacheCreation)}\n出力 ${formatTokens(tokens.output)}`}
                >
                  {formatTokens(agentTokenTotal(tokens))} tok
                </span>
                <span
                  title="応答ごとのコンテキスト使用率（窓に対する割合）の平均と最大"
                  style={{ color: contextColorFor(agent.maxContextPct ?? 0) }}
                >
                  {agent.avgContextPct === null
                    ? 'ctx —'
                    : `ctx ${agent.avgContextPct}%（最大 ${agent.maxContextPct}%）`}
                </span>
                <span title="フォアグラウンド（終わるまで親が待つ）かバックグラウンド（親は先に進む）か">
                  {launchModeLabel(agent.background)}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const TREND_WIDTH = 600;
const TREND_HEIGHT = 80;

// セッション詳細の「コンテキスト」タブ。今の使用率、記録どおりの入力の内訳（キャッシュ）、推移、会話の中身からの推定内訳
export function ContextPanel({ insight }) {
  const { context } = insight;
  if (!context) return <p className="session-detail-empty">コンテキストの記録がありません</p>;
  const { current, breakdown, trend, compactions } = context;
  const pct = contextPercent(current);
  const total = current.contextTokens;
  const max = Math.max(...breakdown.map((row) => row.tokens), 1);
  const cache = [
    ['キャッシュ読み込み', current.cacheReadTokens, '前の応答までに送った分のうち、キャッシュから読んだ量', 2],
    ['キャッシュ書き込み', current.cacheCreationTokens, '今回新しくキャッシュに書いた量（前の応答から増えた分）', 3],
    ['キャッシュなし', current.inputTokens, 'キャッシュを使わずに送った量', 4],
  ];
  return (
    <div className="insight-section">
      <div className="insight-context-head">
        <span className="insight-context-pct" style={{ color: contextColorFor(pct) }}>
          {pct}%
        </span>
        <span className="insight-context-tokens">
          {formatTokens(total)} / {formatTokens(current.contextWindow)}
          {current.model && ` · ${shortModelName(current.model) || current.model}`}
          {compactions > 0 && ` · 自動コンパクト ${compactions} 回`}
        </span>
      </div>
      <div className="insight-context-meter" title="直近の応答のコンテキスト量（窓に対する割合）">
        <span style={{ width: `${pct}%`, background: contextColorFor(pct) }} />
      </div>

      <h4 title="直近の応答の usage に書かれた値そのまま">入力の内訳（記録どおり）</h4>
      <div className="insight-bars">
        {cache.map(([label, tokens, title, series]) => (
          <div key={label} className="insight-bar-row" title={title}>
            <span className="insight-bar-label">{label}</span>
            <span className="insight-bar-track">
              <span className={`insight-bar-fill series-${series}`} style={{ width: `${(tokens / total) * 100}%` }} />
            </span>
            <span className="insight-bar-value">{formatTokens(tokens)}</span>
          </div>
        ))}
      </div>

      <h4 title="応答ごとのコンテキスト使用率。急に下がっているところは自動コンパクト">使用率の推移</h4>
      <svg
        className="insight-trend"
        viewBox={`0 0 ${TREND_WIDTH} ${TREND_HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="コンテキスト使用率の推移"
      >
        <line x1="0" x2={TREND_WIDTH} y1={TREND_HEIGHT / 2} y2={TREND_HEIGHT / 2} className="insight-trend-guide" />
        <polygon
          points={`0,${TREND_HEIGHT} ${trendPoints(trend, TREND_WIDTH, TREND_HEIGHT)} ${TREND_WIDTH},${TREND_HEIGHT}`}
          className="insight-trend-area"
        />
        <polyline points={trendPoints(trend, TREND_WIDTH, TREND_HEIGHT)} className="insight-trend-line" />
      </svg>
      <div className="insight-timeline-axis">
        <span>{formatClock(trend[0]?.[0])}</span>
        <span>50% の線</span>
        <span>{formatClock(trend.at(-1)?.[0], trend[0]?.[0])}</span>
      </div>

      <h4
        title={
          '応答ごとのコンテキストの増え方（今回 = 前回 + 前回の出力 + その間に足された分）から、増えた分を' +
          'その間に足された行へ文字数の比で配った推定。合計は今の量に合わせてある'
        }
      >
        中身の内訳（推定）
      </h4>
      {/* 全体に占める割合の帯。並びは下の一覧と同じ */}
      <div className="insight-stack" aria-hidden="true">
        {breakdown.map((row) => (
          <span
            key={row.key}
            className={`series-${breakdownSeries(row.key)}`}
            style={{ width: `${(row.tokens / total) * 100}%` }}
            title={`${row.key} ${formatTokens(row.tokens)}`}
          />
        ))}
      </div>
      <div className="insight-bars">
        {breakdown.map((row) => (
          <div key={row.key} className="insight-bar-row" title={breakdownTitle(row.key)}>
            <span className="insight-bar-label">{row.key}</span>
            <span className="insight-bar-track">
              <span
                className={`insight-bar-fill series-${breakdownSeries(row.key)}`}
                style={{ width: `${(row.tokens / max) * 100}%` }}
              />
            </span>
            <span className="insight-bar-value">
              {formatTokens(row.tokens)} · {Math.round((row.tokens / total) * 100)}%
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
