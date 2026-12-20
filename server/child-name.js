// 子セッション（サイドバーの Fork。child-session.js）の名前の規則 `<親の claudeSessionId 先頭 8 文字>/<子タイトル>`。
// 表示名から `<8文字>/` を剥がすのは displaySessionName() の 1 つだけで、Claude 側の名前が入ってくる読み口
// （ステータスファイルの name・JSONL の custom-title）で呼ぶ。依存を持たない（claude-session-meta.js 等から
// 読み込むので、循環 import を作らないため）。

// `<16 進 8 文字>/<タイトル>`。タイトルは 1 文字以上（前後の空白は数えない）
const CHILD_NAME_RE = /^([0-9a-f]{8})\/(.*\S.*)$/s;
export const CHILD_TITLE_MAX = 100;

// 名前が規則に合えば {parentPrefix, title}、合わなければ null
export function parseChildName(name) {
  if (typeof name !== 'string') return null;
  const m = name.trim().match(CHILD_NAME_RE);
  return m ? { parentPrefix: m[1], title: m[2].trim() } : null;
}

// 表示用の名前（規則に合えば子タイトルだけ、合わなければそのまま）。文字列でなければそのまま返す
export function displaySessionName(name) {
  return parseChildName(name)?.title ?? name;
}

// 入力された子タイトルを整える。改行・タブ（制御文字）は空白に潰し、前後の空白を除き、長さを切る。空なら null
export function sanitizeChildTitle(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, CHILD_TITLE_MAX)
    .trim();
  return text || null;
}

// session_list の各タブに childOfSessionId（親の完全な claudeSessionId）を付ける。
// rawNameOf(tab) は Claude 側の生の名前（ステータスファイルの name か JSONL の custom-title）。
// 親の候補は今開いているタブの claudeSessionId（同じ ID のタブが 2 つあっても 1 件と数える）で、
// 自分は除く。一致が 0 件・複数件なら付けない。`/branch` の forkedFromSessionId を持つタブには付けない（そちらが本物）。
// 変化が無いタブは同じ参照のまま返す
// 生の名前を持たないタブ（閲覧タブを tmux タブに置き換えた直後など、ステータスファイル・JSONL をまだ読んでいないもの）は、
// 同じ claudeSessionId の別のタブが持つ名前を使う（無いと数秒だけ入れ子から外れ、行が飛ぶ）
export function resolveChildParents(sessions, rawNameOf) {
  const list = sessions || [];
  const ids = [...new Set(list.map((s) => s?.claudeSessionId).filter((id) => typeof id === 'string' && id))];
  const nameById = new Map();
  for (const s of list) {
    const name = s?.claudeSessionId ? rawNameOf(s) : null;
    if (name && !nameById.has(s.claudeSessionId)) nameById.set(s.claudeSessionId, name);
  }
  return list.map((s) => {
    if (!s || s.forkedFromSessionId) return s;
    const parsed = parseChildName(rawNameOf(s) || (s.claudeSessionId ? nameById.get(s.claudeSessionId) : null));
    if (!parsed) return s;
    const matches = ids.filter((id) => id !== s.claudeSessionId && id.startsWith(parsed.parentPrefix));
    return matches.length === 1 ? { ...s, childOfSessionId: matches[0] } : s;
  });
}

// 開いた直後のタブに、JSONL の custom-title（剥がす前の名前）を一度だけ入れる（サーバー再起動で復元した子が、
// refreshTabTitles・refreshStatuses が回るまで入れ子から外れないように）。既に名前を持っていれば読まない。
// readTitle(filePath) は session-summary.js の readSessionTitle（{rawCustomTitle} か null）。値を入れたら true
export async function seedJsonlClaudeName(session, filePath, readTitle) {
  if (!session || !filePath || session.claudeName || session.jsonlClaudeName) return false;
  let titles;
  try {
    titles = await readTitle(filePath);
  } catch {
    return false;
  }
  const raw = titles?.rawCustomTitle || null;
  if (!raw || session.claudeName || session.jsonlClaudeName) return false;
  session.jsonlClaudeName = raw;
  return true;
}
