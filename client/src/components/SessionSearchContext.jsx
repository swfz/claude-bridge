import { useEffect, useRef } from 'react';
import { TbSparkles, TbUser } from 'react-icons/tb';
import { highlightParts } from '../utils/highlight.js';
import { formatElapsed } from '../utils/runningSessions.js';

export function Highlighted({ text, query }) {
  return highlightParts(text, query).map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : part.text));
}

// 検索結果で選んでいるセッションの、当たった発言とその前後のやり取り。groups は離れた箇所ごとのまとまり
export default function SessionSearchContext({ groups, focusId, query, empty }) {
  const bodyRef = useRef(null);

  // 前の発言が長くても、当たった発言が最初から見えるようにする（パネルの中だけを動かす）
  useEffect(() => {
    const body = bodyRef.current;
    const hit = body?.querySelector(`[data-message="${focusId}"]`);
    if (!hit) return;
    const offset = hit.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTop += offset - body.clientHeight / 4;
  }, [groups, focusId]);

  return (
    <div className="session-search-context" ref={bodyRef}>
      {empty && <div className="session-search-empty">{empty}</div>}
      {groups?.map((messages) => (
        <div key={messages[0].id} className="session-search-group">
          {messages.map((m) => {
            const Icon = m.role === 'human' ? TbUser : TbSparkles;
            return (
              <div key={m.id} data-message={m.id} className={`session-search-message${m.hit ? ' hit' : ''}`}>
                <div className="session-search-who">
                  <Icon aria-hidden="true" />
                  {m.role === 'human' ? '指示' : '応答'}
                  <span title={m.ts}>{formatElapsed(m.ts)}</span>
                </div>
                <div className="session-search-body-text">
                  <Highlighted text={m.text} query={query} />
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
