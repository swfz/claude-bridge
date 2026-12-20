// サイドバーのタブのグループ分け。localStorage だけで持つ。
// 既定は cwd のプロジェクト（parseCwd の parent/project。worktree は元リポジトリ側）で自動にまとめ、
// タブを別のグループへ D&D すると手動の割り当て（assign）で上書きする。
// グループのキーは自動が `p:<parent>/<project>`、手動で作ったものが `g:<id>`。
// assign のキーはタブの並びと同じ tabKeyOf（claudeSessionId 優先）で、照合は id / claudeSessionId の両方で当てる。
import { parseCwd } from './cwdLabel.js';
import { tabKeyOf } from './tabOrder.js';

export const TAB_GROUPS_KEY = 'sidebarTabGroups';

const EMPTY_STATE = Object.freeze({ groups: [], assign: {}, collapsed: [], colors: {} });

// ディレクトリ色のパレットの数（index.css の --cal-0〜--cal-7）
export const GROUP_PALETTE_SIZE = 8;
export const GROUP_PALETTE_NAMES = ['紫', '青', '青緑', '砂', '藤', 'オリーブ', '鼠青', '煉瓦'];

function isPaletteIndex(v) {
  return Number.isInteger(v) && v >= 0 && v < GROUP_PALETTE_SIZE;
}

export function autoGroupKeyOf(session) {
  const { parent, project } = parseCwd(session?.cwd);
  if (!project) return 'p:';
  return `p:${parent ? `${parent}/` : ''}${project}`;
}

// 自動グループのキーから見出しを作る（同名プロジェクトの区別は title に回す）
export function autoGroupLabel(key) {
  const path = key.slice(2);
  if (!path) return 'その他';
  return path.split('/').pop();
}

function assignedKeyOf(session, assign, validKeys) {
  const candidates = [session.id, session.claudeSessionId].filter(Boolean);
  for (const k of candidates) {
    const g = assign?.[k];
    if (g && validKeys(g)) return g;
  }
  return null;
}

export function groupKeyOf(session, state) {
  const manualIds = new Set((state?.groups || []).map((g) => `g:${g.id}`));
  const valid = (g) => g.startsWith('p:') || manualIds.has(g);
  return assignedKeyOf(session, state?.assign, valid) || autoGroupKeyOf(session);
}

// 並び済みのタブ（applyTabOrder の結果）をグループに分ける。
// 手動グループは作った順に先頭へ（空でも出す＝D&D の落とし先になるため）、自動グループは最初のタブの出現順。
// グループ内の並びは渡されたタブの順のまま。
export function buildTabGroups(sessions, state) {
  const st = state || EMPTY_STATE;
  const collapsed = new Set(st.collapsed || []);
  const byKey = new Map();
  for (const g of st.groups || []) {
    const key = `g:${g.id}`;
    byKey.set(key, { key, label: g.name, manual: true, collapsed: collapsed.has(key), sessions: [] });
  }
  const autoOrder = [];
  for (const session of sessions || []) {
    const key = groupKeyOf(session, st);
    let group = byKey.get(key);
    if (!group) {
      group = { key, label: autoGroupLabel(key), manual: false, collapsed: collapsed.has(key), sessions: [] };
      byKey.set(key, group);
      autoOrder.push(group);
    }
    group.sessions.push(session);
  }
  const manual = (st.groups || []).map((g) => byKey.get(`g:${g.id}`));
  return [...manual, ...autoOrder].map(nestGroup);
}

// 入れ子の親を選ぶ優先順位（小さいほど優先）。claude を動かしているタブを親にする
function parentRank(session) {
  if (session?.type === 'tmux') return 0;
  if (session?.type === 'readonly') return 2;
  return 1;
}

// 分岐（`/branch`）の入れ子の深さの上限。これより深いものはこの段に揃える
export const MAX_FORK_DEPTH = 2;

// グループ内のタブを、分岐元（forkedFromSessionId。Fork の子は childOfSessionId）の直後に分岐先が来るよう並べ直し、深さを返す。
// 親は「同じ列の中で今開いているタブ」から claudeSessionId で探すので、親のタブを閉じれば子は親の位置に
// 繰り上がって普通のタブになり、孫は一段上がる。別のグループにいる親は見ない（入れ子にしない）。
// 根（親が列に無いもの）の順と、同じ親を持つ子どうしの順は渡された順のまま。
// 返り値は {sessions, depth: Map<ブリッジ id, 深さ>}（深さ 0 のタブは Map に入れない）
export function nestForkedTabs(sessions) {
  const list = sessions || [];
  // 同じ claudeSessionId のタブが 2 つある（閲覧タブを tmux タブに置き換える途中など）ときは
  // claude を動かしている方（tmux > 内蔵 PTY > 閲覧）を親にする。同じ種類なら先に並んでいる方
  const byClaudeId = new Map();
  for (const s of list) {
    if (!s?.claudeSessionId) continue;
    const cur = byClaudeId.get(s.claudeSessionId);
    if (!cur || parentRank(s) < parentRank(cur)) byClaudeId.set(s.claudeSessionId, s);
  }
  const parentOf = (s) => {
    // `/branch` の分岐元（forkedFromSessionId）か、名前の規則で示した親（childOfSessionId。サイドバーの Fork）
    const parentId = s.forkedFromSessionId || s.childOfSessionId;
    const p = parentId ? byClaudeId.get(parentId) : null;
    return p && p !== s ? p : null;
  };
  const children = new Map();
  const roots = [];
  for (const s of list) {
    const p = parentOf(s);
    if (p) {
      if (!children.has(p.id)) children.set(p.id, []);
      children.get(p.id).push(s);
    } else {
      roots.push(s);
    }
  }
  const out = [];
  const depth = new Map();
  const seen = new Set();
  const visit = (s, level) => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    out.push(s);
    const d = Math.min(level, MAX_FORK_DEPTH);
    if (d > 0) depth.set(s.id, d);
    for (const c of children.get(s.id) || []) visit(c, level + 1);
  };
  roots.forEach((s) => visit(s, 0));
  // 親子が輪になっている（通常は起きない）ものは根から辿れないので、渡された順のまま足す
  for (const s of list) if (!seen.has(s.id)) visit(s, 0);
  return { sessions: out, depth };
}

function nestGroup(group) {
  const { sessions, depth } = nestForkedTabs(group.sessions);
  return { ...group, sessions, forkDepth: depth };
}

// 分岐の入れ子の深さ（0 は入れ子でない）
export function forkDepthOf(group, session) {
  return group?.forkDepth?.get(session?.id) || 0;
}

// 表示順（グループ順に並べ直したタブ）。Alt+数字 などのタブ移動をサイドバーの見た目と揃えるため
export function flattenTabGroups(groups) {
  return groups.flatMap((g) => g.sessions);
}

// タブを groupKey のグループへ移す。自動で入るグループと同じなら割り当てを外す
export function assignTabToGroup(state, session, groupKey) {
  const key = tabKeyOf(session);
  if (!key) return state;
  const assign = { ...(state.assign || {}) };
  delete assign[session.id];
  if (session.claudeSessionId) delete assign[session.claudeSessionId];
  if (groupKey && groupKey !== autoGroupKeyOf(session)) assign[key] = groupKey;
  return { ...state, assign };
}

export function createGroup(state, name, id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return state;
  return { ...state, groups: [...(state.groups || []), { id, name: trimmed }] };
}

export function renameGroup(state, id, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return state;
  return { ...state, groups: (state.groups || []).map((g) => (g.id === id ? { ...g, name: trimmed } : g)) };
}

// 手動グループを消す。入っていたタブは自動のグループへ戻る
export function deleteGroup(state, id) {
  const key = `g:${id}`;
  const assign = Object.fromEntries(Object.entries(state.assign || {}).filter(([, g]) => g !== key));
  return {
    ...state,
    groups: (state.groups || []).filter((g) => g.id !== id),
    assign,
    collapsed: (state.collapsed || []).filter((k) => k !== key),
    colors: Object.fromEntries(Object.entries(state.colors || {}).filter(([k]) => k !== key)),
  };
}

// グループの色を固定する（index は --cal-N の N）。null で自動（表示順で回す）に戻す
export function setGroupColor(state, groupKey, index) {
  const colors = { ...(state.colors || {}) };
  if (isPaletteIndex(index)) colors[groupKey] = index;
  else delete colors[groupKey];
  return { ...state, colors };
}

export function toggleGroupCollapsed(state, groupKey) {
  const list = state.collapsed || [];
  return {
    ...state,
    collapsed: list.includes(groupKey) ? list.filter((k) => k !== groupKey) : [...list, groupKey],
  };
}

export function loadTabGroups() {
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_GROUPS_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return EMPTY_STATE;
    const groups = Array.isArray(raw.groups)
      ? raw.groups.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string')
      : [];
    const assign =
      raw.assign && typeof raw.assign === 'object'
        ? Object.fromEntries(Object.entries(raw.assign).filter(([, v]) => typeof v === 'string'))
        : {};
    const collapsed = Array.isArray(raw.collapsed) ? raw.collapsed.filter((k) => typeof k === 'string') : [];
    const colors =
      raw.colors && typeof raw.colors === 'object'
        ? Object.fromEntries(Object.entries(raw.colors).filter(([, v]) => isPaletteIndex(v)))
        : {};
    return { groups, assign, collapsed, colors };
  } catch {
    return EMPTY_STATE;
  }
}

export function saveTabGroups(state) {
  try {
    localStorage.setItem(TAB_GROUPS_KEY, JSON.stringify(state || EMPTY_STATE));
  } catch {
    // 保存できなくてもその場では効く
  }
}

// 畳んだグループは表示中のタブだけ残す（どこを見ているか分からなくならないように）。
// サイドバーの表示と Alt+数字 などのタブ移動で同じ規則を使う
export function visibleTabsOf(group, activeId) {
  return group.collapsed ? group.sessions.filter((s) => s.id === activeId) : group.sessions;
}

// セッション行にディレクトリを出すか。既定値（グループの代表ディレクトリと同じ）は出さず、例外だけ出す。
// 手動グループは代表ディレクトリを持たないので全行に出す。自動グループでは別のディレクトリから
// D&D で移ってきたタブだけが該当する
export function shouldShowDir(session, group) {
  if (!group) return false;
  return Boolean(group.manual) || autoGroupKeyOf(session) !== group.key;
}

// 自動グループの代表ディレクトリ（元になったリポジトリのフルパス）。worktree はリポジトリ側に戻す。
// ホーム配下は `~` に畳む。手動グループや cwd 不明は null
export function representativeDirOf(group) {
  if (!group || group.manual) return null;
  const source = group.sessions?.find((s) => s.cwd && autoGroupKeyOf(s) === group.key);
  if (!source) return null;
  const { project } = parseCwd(source.cwd);
  const cwd = source.cwd.replace(/\/+$/, '');
  const i = cwd.lastIndexOf(`/${project}/`);
  const root = i >= 0 ? cwd.slice(0, i + project.length + 1) : cwd;
  return root.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
}

// サイドバーに出すグループ。共有モードで隠すタブを除き、自動グループは中身が無ければ落とす
// （手動グループは空でも D&D の落とし先として出す）。グループ色の並び順もこれで決まる
export function shownTabGroups(groups, isHidden = () => false) {
  return (groups || [])
    .map((group) => nestGroup({ ...group, sessions: group.sessions.filter((s) => !isHidden(s)) }))
    .filter((group) => group.manual || group.sessions.length > 0);
}

// グループ色（--cal-0〜7）。サイドバー・ホーム・トップバー・カレンダーで同じ色を使う。
// 色を固定したグループ（colors）はその色、それ以外は固定で使われていない色を表示順で回す
// （空きが無ければ全色で回す）。同じ色の重複は許す
export function groupColorIndexMap(groups, colors = {}) {
  const list = groups || [];
  const fixed = new Set(list.map((g) => colors?.[g.key]).filter(isPaletteIndex));
  const free = Array.from({ length: GROUP_PALETTE_SIZE }, (_, i) => i).filter((i) => !fixed.has(i));
  const pool = free.length > 0 ? free : Array.from({ length: GROUP_PALETTE_SIZE }, (_, i) => i);
  let next = 0;
  return new Map(
    list.map((group) => {
      const pinned = colors?.[group.key];
      if (isPaletteIndex(pinned)) return [group.key, pinned];
      return [group.key, pool[next++ % pool.length]];
    }),
  );
}

export function groupColorMap(groups, colors = {}) {
  return new Map([...groupColorIndexMap(groups, colors)].map(([key, i]) => [key, `var(--cal-${i})`]));
}

// cwd に対応するディレクトリグループの色。サイドバーにそのグループが無ければ null（色を付けない）
export function dirColorOf(colorMap, cwd) {
  if (!colorMap || !cwd) return null;
  return colorMap.get(autoGroupKeyOf({ cwd })) || null;
}
