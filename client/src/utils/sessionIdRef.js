// チャット本文に出てくる claude の session ID（UUID）の読み取り。クリックで tmux のセッションとして開くため。
// UUID がセッションのものかは本文からは分からないので、クリックしたときにサーバーが JSONL を探して確かめる

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

// インラインコードは中身全体が ID か、`claude --resume <ID>`（`-r`）のときだけ拾う
const CODE_RE = new RegExp(`^(?:claude\\s+(?:--resume|-r)[\\s=]+)?(${UUID})$`, 'i');
// 地の文。パス・URL・ファイル名・より長い語の一部（`/<ID>`・`<ID>/x`・`<ID>.jsonl`・`x-<ID>`）は拾わない
const BARE_RE = new RegExp(`(?<![\\w/.@~%\\\\-])${UUID}(?![\\w/\\\\-]|\\.\\w)`, 'gi');

// インラインコードの中身から session ID を取り出す（小文字に揃える）。無ければ null
export function parseSessionIdCode(text) {
  if (typeof text !== 'string') return null;
  return CODE_RE.exec(text.trim())?.[1].toLowerCase() ?? null;
}

// 地の文から session ID を探す。[{start, end, raw}]（出現順）
export function findSessionIds(text) {
  if (typeof text !== 'string' || !text) return [];
  return [...text.matchAll(BARE_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length, raw: m[0] }));
}
