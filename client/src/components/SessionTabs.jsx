import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TbChartBar,
  TbChevronDown,
  TbEye,
  TbFolder,
  TbGitFork,
  TbLock,
  TbLockOpen,
  TbPencil,
  TbPictureInPicture,
  TbPower,
  TbRefresh,
  TbStar,
  TbStarFilled,
  TbTag,
  TbTerminal2,
  TbTrash,
  TbX,
} from 'react-icons/tb';
import { parseCwd } from '../utils/cwdLabel.js';
import { contextPercent, formatTokens, isUsageNotable, sidebarUsageColor } from '../utils/contextUsage.js';
import { shortModelName } from '../utils/modelLabel.js';
import {
  autoGroupKeyOf,
  forkDepthOf,
  GROUP_PALETTE_NAMES,
  GROUP_PALETTE_SIZE,
  groupColorMap,
  representativeDirOf,
  shouldShowDir,
  shownTabGroups,
  visibleTabsOf,
} from '../utils/tabGroups.js';
import ShortcutHints from './ShortcutHints.jsx';
import AgentIcon from './AgentIcon.jsx';
import { agentLabelOf } from '../utils/agentLabel.js';
import TabHoverCard from './TabHoverCard.jsx';
import './SessionTabs.css';

const MIN_WIDTH = 160;
const MAX_WIDTH = 480;
const DEFAULT_WIDTH = 240;
const COLLAPSED_WIDTH = 48;
const CARD_DELAY_MS = 300;
// 使用率の輪の半径（viewBox 14x14、線の太さ 2.5）
const RING_RADIUS = 5.5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

function readStoredWidth() {
  const stored = Number(localStorage.getItem('sidebarWidth'));
  if (!Number.isFinite(stored) || stored <= 0) return DEFAULT_WIDTH;
  return Math.max(MIN_WIDTH, Math.min(stored, MAX_WIDTH));
}

// 折りたたみ時はプロジェクト名の頭文字だけで見分ける（Chrome の favicon 相当）
function miniLabel(project) {
  if (!project) return '?';
  const parts = String(project)
    .split(/[-_.\s]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return parts
      .slice(0, 3)
      .map((part) => part[0])
      .join('')
      .toUpperCase();
  }
  return String(project).slice(0, 2).toUpperCase();
}

// 詳細カードに出す親子関係。分岐先なら分岐元、Fork の子なら親（開いていればそのタブ名、無ければ ID の先頭）
function forkRowOf(session, group) {
  const from = session.forkedFromSessionId || session.childOfSessionId;
  if (!from) return null;
  const parent = group?.sessions?.find((s) => s.claudeSessionId === from);
  const parentLabel = parent?.name || from.slice(0, 8);
  return session.forkedFromSessionId
    ? { label: '分岐元', value: `${parentLabel}（/branch）` }
    : { label: '親', value: `${parentLabel}（Fork。会話は引き継いでいません）` };
}

// コンテキスト使用率の輪。使用率は履歴を読み込んだ後（＝タブを開いた後）にしか分からないので、
// 無いときも同じ大きさの枠だけ置き、届いた瞬間にタイトルの幅が変わらないようにする
function ContextRing({ usage }) {
  if (!usage) return <span className="tab-context" />;
  const pct = contextPercent(usage);
  return (
    <span className="tab-context" role="img" aria-label={`コンテキスト ${pct}%`}>
      <svg viewBox="0 0 14 14" aria-hidden="true">
        <circle className="tab-context-track" cx="7" cy="7" r={RING_RADIUS} />
        <circle
          className="tab-context-fill"
          cx="7"
          cy="7"
          r={RING_RADIUS}
          style={{ stroke: sidebarUsageColor(pct) }}
          strokeDasharray={`${(pct / 100) * RING_LENGTH} ${RING_LENGTH}`}
        />
      </svg>
    </span>
  );
}

// Fork（子セッションを起こす）を出すタブ: 割るペインを持つ tmux タブで、親の ID が分かっているもの
function canSpawnChild(session) {
  return Boolean(session.alive && session.type === 'tmux' && session.paneId && session.claudeSessionId);
}

// 子タイトルの入力欄。タブの上に重ねる（行の高さ・他の行の位置を変えない）。Enter で起こし、Esc・外へのフォーカス移動で取り消す
function ChildTitleInput({ parentName, onSubmit, onCancel }) {
  const [value, setValue] = useState('');
  const stop = (e) => e.stopPropagation();
  return (
    <input
      className="tab-child-input"
      autoFocus
      value={value}
      maxLength={100}
      placeholder="子セッションのタイトル"
      title={`${parentName} の子セッション（会話は引き継がない新規）のタイトル。Enter で起動・Esc で取消`}
      aria-label={`${parentName} の子セッションのタイトル`}
      onChange={(e) => setValue(e.target.value)}
      onClick={stop}
      onMouseDown={stop}
      onBlur={onCancel}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (value.trim()) onSubmit(value.trim());
        }
      }}
    />
  );
}

// グループの色を選ぶパレット（見出しの直下に差し込む）。selected は固定した色の番号、null なら自動
function GroupColorPalette({ selected, onPick }) {
  return (
    <div className="tab-group-palette" role="group" aria-label="グループの色">
      {Array.from({ length: GROUP_PALETTE_SIZE }, (_, i) => (
        <button
          key={i}
          type="button"
          className={`tab-group-swatch${selected === i ? ' selected' : ''}`}
          style={{ background: `var(--cal-${i})` }}
          onClick={() => onPick(i)}
          title={GROUP_PALETTE_NAMES[i]}
          aria-label={GROUP_PALETTE_NAMES[i]}
          aria-pressed={selected === i}
        />
      ))}
      <button
        type="button"
        className={`tab-group-swatch-auto${selected === null ? ' selected' : ''}`}
        onClick={() => onPick(null)}
        title="自動（並び順で色を回す）"
        aria-pressed={selected === null}
      >
        自動
      </button>
    </div>
  );
}

export default function SessionTabs({
  sessions,
  groups,
  groupActions,
  groupColors,
  activeSessionId,
  homeActive,
  analyticsActive,
  attentionIds,
  sensitiveIds,
  starredIds,
  pipSessionId,
  contextBySession,
  shareMode,
  onHome,
  onAnalytics,
  onSelect,
  onKill,
  onRestart,
  onRemovePast,
  onDetachTmux,
  onTerminateTmux,
  onSpawnChild,
  onCloseReadonly,
  onToggleStar,
  onToggleSensitive,
  onNew,
  onReorder,
}) {
  const [width, setWidth] = useState(readStoredWidth);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('sidebarCollapsed') === '1');
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragging = useRef(false);
  const startX = useRef(0);
  const startWidth = useRef(0);

  useEffect(() => {
    localStorage.setItem('sidebarWidth', String(width));
  }, [width]);

  useEffect(() => {
    localStorage.setItem('sidebarCollapsed', collapsed ? '1' : '0');
  }, [collapsed]);

  const onDragStart = useCallback((e) => {
    e.preventDefault();
    dragging.current = true;
    startX.current = e.clientX;
    startWidth.current = widthRef.current;

    const onMove = (ev) => {
      if (!dragging.current) return;
      const delta = ev.clientX - startX.current;
      setWidth(Math.max(MIN_WIDTH, Math.min(startWidth.current + delta, MAX_WIDTH)));
    };
    const onUp = () => {
      dragging.current = false;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, []);

  // タブの D&D 並べ替え。落とす位置は対象タブの上半分なら前、下半分なら後ろ
  // 別グループのタブ・見出しへ落とすとそのグループへ移す（groupKey を onReorder に添える）
  const [dragId, setDragId] = useState(null);
  const [dragGroupKey, setDragGroupKey] = useState(null);
  const [dropTarget, setDropTarget] = useState(null); // {id, after} | {group}
  // 子タイトルを入力しているタブの id（Fork ボタンで開く）
  const [childInputFor, setChildInputFor] = useState(null);
  // 色を選んでいるグループのキー（見出しのドットのクリックで開く）
  const [colorPickerKey, setColorPickerKey] = useState(null);
  // Esc・パレットの外側のクリックで閉じる
  useEffect(() => {
    if (!colorPickerKey) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setColorPickerKey(null);
    };
    const onDown = (e) => {
      if (!e.target.closest?.('.tab-group-palette, .tab-group-dot')) setColorPickerKey(null);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [colorPickerKey]);
  // 詳細カードを出しているタブ {id, left, top}。中身は描画のたびに id から引く
  const [card, setCard] = useState(null);
  const cardTimer = useRef(null);
  const hideCard = useCallback(() => {
    clearTimeout(cardTimer.current);
    setCard(null);
  }, []);
  useEffect(() => () => clearTimeout(cardTimer.current), []);
  const showCardLater = (id, el) => {
    clearTimeout(cardTimer.current);
    cardTimer.current = setTimeout(() => {
      if (!el.isConnected) return;
      const left = el.closest('.session-tabs').getBoundingClientRect().right + 4;
      setCard({ id, left, top: el.getBoundingClientRect().top });
    }, CARD_DELAY_MS);
  };
  // タッチでは出さない（離れる操作が無く出たままになる）。押したら閉じる（選択・ボタン・D&D の邪魔をしない）
  const cardPropsOf = (session) => ({
    onPointerEnter: (e) => {
      if (e.pointerType === 'mouse' && childInputFor !== session.id) showCardLater(session.id, e.currentTarget);
    },
    onPointerLeave: hideCard,
    onPointerDown: hideCard,
    onFocus: (e) => {
      if (e.target.matches('.tab-action:focus-visible')) showCardLater(session.id, e.currentTarget);
    },
    onBlur: hideCard,
  });
  const endDrag = useCallback(() => {
    setDragId(null);
    setDragGroupKey(null);
    setDropTarget(null);
  }, []);
  const movedGroupKey = (groupKey) => (groupKey && groupKey !== dragGroupKey ? groupKey : undefined);
  const dndPropsOf = (session, groupKey) =>
    // 子タイトルの入力中はドラッグさせない（入力欄の文字選択がタブの D&D になるため）
    onReorder && childInputFor !== session.id
      ? {
          draggable: true,
          onDragStart: (e) => {
            setDragId(session.id);
            setDragGroupKey(groupKey || null);
            e.dataTransfer.effectAllowed = 'move';
            // Firefox はデータを積まないとドラッグが始まらない
            e.dataTransfer.setData('text/plain', session.id);
          },
          onDragOver: (e) => {
            if (!dragId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const rect = e.currentTarget.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            setDropTarget((prev) =>
              prev?.id === session.id && prev.after === after ? prev : { id: session.id, after },
            );
          },
          onDrop: (e) => {
            if (!dragId) return;
            e.preventDefault();
            const rect = e.currentTarget.getBoundingClientRect();
            onReorder(dragId, session.id, e.clientY > rect.top + rect.height / 2, movedGroupKey(groupKey));
            endDrag();
          },
          onDragEnd: endDrag,
        }
      : {};
  const dndClassOf = (session) => {
    if (!dragId) return '';
    if (session.id === dragId) return ' tab-dragging';
    if (dropTarget?.id === session.id && session.id !== dragId) {
      return dropTarget.after ? ' tab-drop-after' : ' tab-drop-before';
    }
    return '';
  };

  // グループ見出しへの D&D（グループの末尾へ入れる）
  const groupDndPropsOf = (group) =>
    onReorder
      ? {
          onDragOver: (e) => {
            if (!dragId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setDropTarget((prev) => (prev?.group === group.key ? prev : { group: group.key }));
          },
          onDrop: (e) => {
            if (!dragId) return;
            e.preventDefault();
            const last = group.sessions.filter((s) => s.id !== dragId).at(-1);
            onReorder(dragId, last?.id || null, true, movedGroupKey(group.key));
            endDrag();
          },
        }
      : {};

  const handleCreateGroup = () => {
    const name = window.prompt('新しいグループの名前');
    if (name?.trim()) groupActions?.onCreate(name);
  };
  const handleRenameGroup = (group) => {
    const name = window.prompt('グループ名', group.label);
    if (name?.trim()) groupActions?.onRename(group.key.slice(2), name);
  };
  const handleDeleteGroup = (group) => {
    if (window.confirm(`グループ「${group.label}」を削除しますか？（タブはプロジェクトのグループへ戻ります）`)) {
      groupActions?.onDelete(group.key.slice(2));
    }
  };

  // 共有モード中のセンシティブ指定はタブごと出さない（マスク表示だと
  // 「隠しているセッションがある」事実自体が見えてしまうため）。
  const isHidden = (session) => shareMode && session.claudeSessionId && sensitiveIds?.has(session.claudeSessionId);
  // 自動グループは中身が無ければ出さない。手動グループは空でも落とし先として出す
  const shownGroups = shownTabGroups(
    groups || [{ key: '', label: '', manual: false, collapsed: false, sessions }],
    isHidden,
  );

  // グループ色（見出しのドット・ガイド線・ディレクトリ前のドット）。固定した色が優先で、残りは並び順で
  // パレットを回す（ホーム・トップバー・カレンダーも同じ規則）
  const colorByKey = groupColorMap(shownGroups, groupColors);

  // カードの対象。行が消えたとき（畳んだグループで別タブへ移った・共有モードで隠れた）は pointerleave が来ないので、
  // 今出ている行だけから探し、無ければ state も消す（残すと、行が戻ったときにカードがひとりでに出る）
  const cardGroup = card && shownGroups.find((g) => visibleTabsOf(g, activeSessionId).some((s) => s.id === card.id));
  const cardTarget = cardGroup ? { group: cardGroup, session: cardGroup.sessions.find((s) => s.id === card.id) } : null;
  const cardOrphaned = Boolean(card) && !cardTarget;
  useEffect(() => {
    if (cardOrphaned) hideCard();
  }, [cardOrphaned, hideCard]);

  const shownWidth = collapsed ? COLLAPSED_WIDTH : width;

  return (
    <div className={`session-tabs ${collapsed ? 'collapsed' : ''}`} style={{ width: shownWidth, minWidth: shownWidth }}>
      {/* 折りたたみ中は幅固定なのでリサイズハンドルは出さない */}
      {!collapsed && (
        <div className="sidebar-resize-handle" onMouseDown={onDragStart} onDragStart={(e) => e.preventDefault()} />
      )}
      <div className="sidebar-head">
        <button
          className="sidebar-toggle"
          onClick={() => {
            hideCard();
            setCollapsed((c) => !c);
          }}
          title={collapsed ? 'タブリストを開く' : 'タブリストを閉じる'}
          aria-label={collapsed ? 'タブリストを開く' : 'タブリストを閉じる'}
          aria-expanded={!collapsed}
        >
          {collapsed ? '»' : '«'}
        </button>
      </div>
      <button
        className={`tab-home ${homeActive ? 'active' : ''}`}
        onClick={onHome}
        title="ホーム（起動中セッション一覧）"
      >
        {collapsed ? '⌂' : '⌂ Home'}
      </button>
      <button
        className={`tab-analytics ${analyticsActive ? 'active' : ''}`}
        onClick={onAnalytics}
        title="Analytics（稼働の振り返り）"
        aria-label="Analytics"
      >
        <TbChartBar aria-hidden="true" />
        {!collapsed && ' Analytics'}
      </button>
      <button className="tab-new" onClick={onNew} title="新しいセッション">
        {collapsed ? '＋' : '＋ 新しいセッション'}
      </button>
      <div className="tabs-list" onScroll={hideCard}>
        {shownGroups.map((group) => {
          const visible = visibleTabsOf(group, activeSessionId);
          const hasActive = group.sessions.some((s) => s.id === activeSessionId);
          const dropping = dropTarget?.group === group.key;
          const groupColor = colorByKey.get(group.key);
          if (!groups) return visible.map((session) => renderTab(session, group));
          // 見出しにはグループ名（＝リポジトリ名）を優先し、代表ディレクトリは置き場所（親パス）だけ出す。
          // フルパスは tooltip
          const repDir = representativeDirOf(group);
          const repParent = repDir ? repDir.slice(0, repDir.lastIndexOf('/')) || '/' : null;
          // 折りたたみ表示では見出しを出さず、色ドットだけで区切る（名前は tooltip）
          const header = collapsed ? (
            <span className="tab-group-mini-dot" style={{ background: groupColor }} />
          ) : (
            <div
              className={`tab-group-header${group.manual ? ' manual' : ''}${dropping ? ' tab-group-drop' : ''}${group.collapsed && hasActive ? ' has-active' : ''}`}
              onClick={() => groupActions?.onToggle(group.key)}
              title={group.manual ? group.label : repDir || group.key.slice(2) || 'cwd 不明'}
              {...groupDndPropsOf(group)}
            >
              <TbChevronDown className={`tab-group-caret${group.collapsed ? ' closed' : ''}`} aria-hidden="true" />
              {group.manual ? (
                <TbTag className="tab-group-kind" aria-label="自作グループ" />
              ) : (
                <TbFolder className="tab-group-kind" aria-label="ディレクトリグループ" />
              )}
              <button
                type="button"
                className={`tab-group-dot${colorPickerKey === group.key ? ' open' : ''}`}
                style={{ background: groupColor }}
                onClick={(e) => {
                  e.stopPropagation();
                  setColorPickerKey((k) => (k === group.key ? null : group.key));
                }}
                title="グループの色を選ぶ"
                aria-label="グループの色を選ぶ"
                aria-expanded={colorPickerKey === group.key}
              />
              <span className="tab-group-label">{group.label}</span>
              {repDir && (
                <span className="tab-group-dir" title={repDir}>
                  {repParent}
                </span>
              )}
              <span className="tab-group-count">{group.sessions.length}</span>
              {group.manual && (
                <span className="tab-group-actions">
                  <button
                    className="tab-group-action"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRenameGroup(group);
                    }}
                    title="名前を変える"
                    aria-label="グループ名を変える"
                  >
                    <TbPencil />
                  </button>
                  <button
                    className="tab-group-action"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteGroup(group);
                    }}
                    title="グループを削除"
                    aria-label="グループを削除"
                  >
                    <TbTrash />
                  </button>
                </span>
              )}
            </div>
          );
          return (
            <div
              key={group.key}
              className={`tab-group${group.manual ? ' manual' : ''}${group.collapsed ? ' is-collapsed' : ''}${hasActive ? ' has-active' : ''}`}
              title={collapsed ? group.label : undefined}
            >
              {header}
              {!collapsed && colorPickerKey === group.key && (
                <GroupColorPalette
                  selected={groupColors?.[group.key] ?? null}
                  onPick={(index) => {
                    groupActions?.onColor(group.key, index);
                    setColorPickerKey(null);
                  }}
                />
              )}
              {visible.length > 0 && (
                <div className="tab-group-body" style={groupColor ? { '--group-color': groupColor } : undefined}>
                  {visible.map((session) => renderTab(session, group))}
                </div>
              )}
            </div>
          );
        })}
        {groups && !collapsed && groupActions && (
          <button
            className="tab-group-new"
            onClick={handleCreateGroup}
            title="手動のグループを作る（タブを D&D で入れる）"
          >
            ＋ グループ
          </button>
        )}
      </div>
      {/* 折りたたみ中は幅が足りないので出さない */}
      {!collapsed && <ShortcutHints />}
      {!collapsed && cardTarget && renderCard()}
    </div>
  );

  // 1 行の行に出さない詳細。ホバー中は右端が操作ボタンで隠れるので、行に出しているものもここで読めるようにする
  function renderCard() {
    const { group, session } = cardTarget;
    const { worktree } = parseCwd(session.cwd);
    const { dot, isStarredTab, isSensitiveTab, isPipTab } = tabStateOf(session);
    const usage = contextBySession?.get(session.id) || null;
    const pct = usage ? contextPercent(usage) : 0;
    const marks = [
      isStarredTab && 'Star 付き',
      isSensitiveTab && '共有モード中は隠す',
      isPipTab && 'プレビューか差分を小窓に表示中',
    ].filter(Boolean);
    const rows = [
      { label: '状態', value: dot.title },
      shortModelName(usage?.model) && { label: 'モデル', value: usage.model, mono: true },
      usage && {
        label: 'コンテキスト',
        value: `${pct}%（${formatTokens(usage.contextTokens)} / ${formatTokens(usage.contextWindow)}）`,
        color: isUsageNotable(pct) ? sidebarUsageColor(pct) : undefined,
      },
      session.cwd && { label: 'ディレクトリ', value: session.cwd, mono: true },
      worktree && { label: 'worktree', value: worktree },
      { label: 'エージェント', value: agentLabelOf(session.agent) },
      { label: '実行形態', value: TYPE_LABELS[session.type || 'pty'] || session.type },
      forkRowOf(session, group),
      marks.length > 0 && { label: '印', value: marks.join('・') },
    ].filter(Boolean);
    return <TabHoverCard anchor={card} title={session.name} rows={rows} />;
  }

  // 行と詳細カードで共通の状態
  function tabStateOf(session) {
    const hasAttention = session.alive && attentionIds?.has(session.id);
    const isWaiting = Boolean(session.waitingFor) && session.alive;
    return {
      hasAttention,
      dot: statusDotOf(session, { isWaiting, hasAttention }),
      // Star / センシティブはホームと同じ claudeSessionId 単位。付け外しは展開表示のホバーボタンとホーム
      isStarredTab: Boolean(session.claudeSessionId && starredIds?.has(session.claudeSessionId)),
      isSensitiveTab: Boolean(session.claudeSessionId && sensitiveIds?.has(session.claudeSessionId)),
      // プレビューか差分を小窓（PiP）に出しているセッション。小窓は他のタブへ移っても残るので、どこから開いたかを示す
      isPipTab: Boolean(pipSessionId) && session.id === pipSessionId,
    };
  }

  function renderTab(session, group) {
    const groupKey = group?.key;
    const { project, worktree } = parseCwd(session.cwd);
    const { hasAttention, dot, isStarredTab, isSensitiveTab, isPipTab } = tabStateOf(session);
    // `/branch` の分岐先は同じグループの分岐元の直下に一段字下げする（折りたたみ表示・畳んだグループでは字下げしない）
    const forkDepth = !collapsed && group && !group.collapsed ? forkDepthOf(group, session) : 0;
    const forkClass = forkDepth > 0 ? ` tab-fork tab-fork-${forkDepth}` : '';
    const className = `tab ${session.id === activeSessionId ? 'active' : ''} ${!session.alive ? 'dead' : ''} ${hasAttention ? 'tab-attention' : ''}${forkClass}${dndClassOf(session)}`;

    if (collapsed) {
      // 折りたたみ時はアイコン相当（頭文字＋状態）だけ。詳細は tooltip に逃がす
      const typeLabel = TYPE_LABELS[session.type || 'pty'] ? ` [${TYPE_LABELS[session.type || 'pty']}]` : '';
      const markLabel = `${isStarredTab ? ' / ★ Star' : ''}${isSensitiveTab ? ' / 🔒 共有時は非表示' : ''}${isPipTab ? ' / ⧉ 小窓に表示中' : ''}`;
      return (
        <div
          key={session.id}
          {...dndPropsOf(session, groupKey)}
          className={`${className} tab-mini`}
          onClick={() => session.alive && onSelect(session.id)}
          title={`${session.name} [${agentLabelOf(session.agent)}]${typeLabel} / ${dot.title}${markLabel}\n${session.cwd || ''}`}
        >
          <span className="tab-mini-avatar">{miniLabel(project)}</span>
          <AgentIcon agent={session.agent} className="tab-mini-agent" />
          <span className={`tab-status ${dot.className}`} />
          {(isStarredTab || isSensitiveTab || isPipTab) && (
            <span className="tab-mini-marks">
              {isStarredTab && <TbStarFilled className="tab-mark tab-mark-star" />}
              {isSensitiveTab && <TbLock className="tab-mark tab-mark-lock" />}
              {isPipTab && <TbPictureInPicture className="tab-mark tab-mark-pip" />}
            </span>
          )}
        </div>
      );
    }

    // コンテキスト使用率は展開表示のみ（折りたたみ時は幅が足りない）
    const contextUsage = contextBySession?.get(session.id) || null;
    const showDir = shouldShowDir(session, group) && Boolean(project);
    // 見出しと同じリポジトリなら名前の繰り返しになるので、違いが分かる worktree 名のほうを出す
    const dirLabel = showDir ? project : worktree;
    // 対応するディレクトリグループが表示されていれば、その色のドットで出どころを紐づける
    const dirColor = showDir ? colorByKey.get(autoGroupKeyOf(session)) : null;
    const typeLabel = TYPE_LABELS[session.type || 'pty'];
    const TypeIcon = TYPE_ICONS[session.type || 'pty'];
    return (
      <div
        key={session.id}
        {...dndPropsOf(session, groupKey)}
        {...cardPropsOf(session)}
        className={className}
        onClick={() => session.alive && onSelect(session.id)}
      >
        <div className="tab-row">
          <span className={`tab-status ${dot.className}`} role="img" aria-label={dot.title} />
          {/* Star / 🔒 / 小窓はタブを探す手がかりなのでタイトルの前に置く。右端だとホバーのボタンに隠れる */}
          {isStarredTab && <TbStarFilled className="tab-mark tab-mark-star" aria-label="Star 付き" />}
          {isSensitiveTab && <TbLock className="tab-mark tab-mark-lock" aria-label="共有モード中は隠すセッション" />}
          {isPipTab && <TbPictureInPicture className="tab-mark tab-mark-pip" aria-label="小窓に表示中" />}
          <AgentIcon agent={session.agent} className="tab-agent" />
          <span className="tab-name">{session.name}</span>
          {dirLabel && (
            <span className="tab-dir">
              {dirColor && <span className="tab-dir-dot" style={{ background: dirColor }} />}
              <span className="tab-dir-text">{dirLabel}</span>
            </span>
          )}
          {/* tmux は既定なので出さない。それ以外の実行形態だけ薄いアイコンで例外として示す */}
          {typeLabel && TypeIcon && <TypeIcon className="tab-type" aria-label={typeLabel} />}
          <ContextRing usage={contextUsage} />
        </div>
        <span className="tab-actions">
          {/* Star / 🔒 の付け外し。キーが claudeSessionId なので未解決のタブには出さない */}
          {session.claudeSessionId && onToggleStar && (
            <button
              className={`tab-action tab-toggle-star${isStarredTab ? ' on' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleStar(session.claudeSessionId);
              }}
              title={isStarredTab ? 'Star: 付いている（押すと外す）' : 'Star: なし（押すと付ける＝未解決／続きをやる）'}
              aria-label={isStarredTab ? 'Star を外す' : 'Star を付ける'}
              aria-pressed={isStarredTab}
            >
              {isStarredTab ? <TbStarFilled /> : <TbStar />}
            </button>
          )}
          {session.claudeSessionId && onToggleSensitive && (
            <button
              className={`tab-action tab-toggle-lock${isSensitiveTab ? ' on' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSensitive(session.claudeSessionId);
              }}
              title={
                isSensitiveTab
                  ? '共有モードで隠す: オン（押すと解除）'
                  : '共有モードで隠す: オフ（押すと共有モード中はこのタブを隠す）'
              }
              aria-label={isSensitiveTab ? '共有モードで隠す指定を外す' : '共有モード中は隠す'}
              aria-pressed={isSensitiveTab}
            >
              {isSensitiveTab ? <TbLock /> : <TbLockOpen />}
            </button>
          )}
          {onSpawnChild && canSpawnChild(session) && (
            <button
              className="tab-action tab-spawn-child"
              onClick={(e) => {
                e.stopPropagation();
                setChildInputFor(session.id);
              }}
              title="子セッションを起こす（会話は引き継がず、このペインを割って worktree で新規に起動）"
              aria-label="子セッションを起こす"
            >
              <TbGitFork />
            </button>
          )}
          {session.alive && session.type === 'tmux' && onTerminateTmux && (
            <button
              className="tab-action tab-terminate"
              onClick={(e) => {
                e.stopPropagation();
                onTerminateTmux(session);
              }}
              title="claude を終了してペインを閉じる"
              aria-label="claude を終了してペインを閉じる"
            >
              <TbPower />
            </button>
          )}
          {!session.alive && (
            <button
              className="tab-action tab-restart"
              onClick={(e) => {
                e.stopPropagation();
                onRestart(session.id);
              }}
              title="同じ設定で再起動"
              aria-label="同じ設定で再起動"
            >
              <TbRefresh />
            </button>
          )}
          <button
            className="tab-action tab-close"
            onClick={(e) => {
              e.stopPropagation();
              if (!session.alive) onRemovePast(session.id);
              else if (session.type === 'tmux') onDetachTmux(session.id);
              else if (session.type === 'readonly') onCloseReadonly(session.id);
              else onKill(session.id);
            }}
            title={closeTitleOf(session)}
            aria-label={closeTitleOf(session)}
          >
            <TbX />
          </button>
        </span>
        {childInputFor === session.id && onSpawnChild && canSpawnChild(session) && (
          <ChildTitleInput
            parentName={session.name}
            onSubmit={(title) => {
              setChildInputFor(null);
              onSpawnChild(session, title);
            }}
            onCancel={() => setChildInputFor(null)}
          />
        )}
      </div>
    );
  }
}

// 実行形態のうち例外として示すもの（tmux は既定なので載せない。内蔵 PTY は type を持たない）
const TYPE_LABELS = { readonly: '閲覧', pty: '内蔵' };
const TYPE_ICONS = { readonly: TbEye, pty: TbTerminal2 };

function closeTitleOf(session) {
  if (!session.alive) return '履歴から削除';
  if (session.type === 'tmux' || session.type === 'readonly') return '閉じる';
  return 'セッションを終了';
}

// 行頭ドット 1 か所で状態を表す（文字ラベルは使わない）。
// 色は意味を固定する: 緑＝動いている（処理中は点滅・応答完了で未確認は光る）、黄＝操作が必要、赤＝エラー
function statusDotOf(session, { isWaiting, hasAttention }) {
  if (!session.alive) return { className: 'tab-status-dead', title: '停止' };
  if (session.status === 'failed') return { className: 'tab-status-failed', title: '起動に失敗しました' };
  if (session.status === 'starting') return { className: 'tab-status-starting', title: '起動中…' };
  if (isWaiting) {
    return {
      className: 'tab-status-waiting',
      title: session.waitingFor === 'permission prompt' ? '許可待ち' : '回答待ち',
    };
  }
  if (session.status === 'busy') return { className: 'tab-status-busy', title: '処理中' };
  if (hasAttention) return { className: 'tab-status-attention', title: '応答が完了しました（未確認）' };
  // ターンは終わって入力を受け付けるが、裏でサブエージェント・シェルが動いている（Claude Code の status: 'shell'）
  if (session.status === 'shell') return { className: 'tab-status-shell', title: '入力待ち（裏で実行中）' };
  if (session.status === 'idle') return { className: 'tab-status-idle', title: '入力待ち' };
  return { className: 'tab-status-none', title: session.status || '状態不明' };
}
