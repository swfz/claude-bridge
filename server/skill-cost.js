import { extractTextContent, skillNameOf } from './jsonl-utils.js';

// スキルのコスパ（Analytics）: スキルごとの「固定」と「変動」の推定トークン。
//
// - 固定: スキル一覧（名前と description）。Claude Code は一覧を attachment（type: skill_listing）で会話に足し、
//   以降のリクエストには毎回載る。一覧の 1 行（`- <名前>: <description>`）の推定トークン × 載せて送ったリクエスト数
// - 変動: 呼んだスキルの SKILL.md の本文。展開された行（isMeta の user レコード）以降のリクエストに毎回載る。
//   本文の推定トークン × 載せて送ったリクエスト数
//
// どちらも圧縮（compact_boundary）で会話から消える。圧縮の後に Claude Code が一覧を送り直したり（skill_listing）、
// 呼んだスキルの本文を入れ直したり（invoked_skills）するので、それを拾い直す。
//
// 一覧はほぼ同じ中身がセッションごとに繰り返されるので、スキル名 -> 推定トークンの表を中身のハッシュ（sig）で
// 1 つにまとめて持ち、ファイル・日ごとには「どの一覧を何回送ったか」だけを数える（キャッシュと画面への転送を小さくするため）。

// 一覧をスキルごとに分けられなかった分（names の無い 2026-05 以前の形式など）のキー
export const UNSPLIT_SKILL = '';

// 文字数からの推定トークン。ASCII は 4 文字で 1、それ以外（日本語など）は 1 文字で 1 とみなす。
// description・本文は日本語が多いので、全体を 4 文字で 1 とすると大きく少なく見積もる
export function estimateTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.round(ascii / 4 + other);
}

// 一覧の attachment をスキルごとの [名前, 推定トークン] にする。行の並びと names が一致しないときは
// 分けずに 1 つ（UNSPLIT_SKILL）にまとめる
export function listingChunks(attachment) {
  const content = typeof attachment?.content === 'string' ? attachment.content : '';
  if (!content) return [];
  const names = Array.isArray(attachment.names) ? attachment.names : null;
  const chunks = content.split(/\n(?=- )/);
  const split =
    names &&
    names.length === chunks.length &&
    chunks.every((chunk, i) => typeof names[i] === 'string' && names[i] && chunk.startsWith(`- ${names[i]}`));
  if (!split) return [[UNSPLIT_SKILL, estimateTokens(content)]];
  return chunks.map((chunk, i) => [names[i], estimateTokens(chunk)]);
}

// 一覧の表のキー。中身（名前とトークンの組）が同じなら同じキーになる
export function listingSig(listing) {
  const text = Object.keys(listing)
    .sort()
    .map((name) => `${name}\t${listing[name]}`)
    .join('\n');
  // FNV-1a（32bit）
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16)}-${Object.keys(listing).length}`;
}

export const emptySkillContext = () => ({ sig: null, bodies: {} });

// 一覧を今の会話に足す。同じ名前は置き換える（再開・圧縮後に送り直された一覧で二重に数えない）
function addListing(entry, attachment, listings) {
  const chunks = listingChunks(attachment);
  if (chunks.length === 0) return;
  const ctx = entry.skillCtx;
  const merged = { ...(ctx.sig ? listings[ctx.sig] : null) };
  for (const [name, tokens] of chunks) {
    // 分けられない一覧の差分は、初回の一覧に足す
    merged[name] = name === UNSPLIT_SKILL && !attachment.isInitial ? (merged[name] || 0) + tokens : tokens;
  }
  const sig = listingSig(merged);
  listings[sig] ||= merged;
  ctx.sig = sig;
}

function addBody(entry, name, text) {
  // __proto__ などの名前で prototype を書き換えない
  if (!name || name in Object.prototype) return;
  const tokens = estimateTokens(text);
  if (tokens > 0) entry.skillCtx.bodies[name] = tokens;
}

// 会話に載っているスキルの一覧と本文を追う。/branch で複製された行（forkedFrom）も会話の中身なので追う
// （リクエストの回数は元のセッションで数える）。attachment の行なら true（ほかの集計には使わない）
export function trackSkillContext(entry, record, listings) {
  if (record.type === 'attachment') {
    const attachment = record.attachment;
    if (attachment?.type === 'skill_listing') addListing(entry, attachment, listings);
    else if (attachment?.type === 'invoked_skills' && Array.isArray(attachment.skills)) {
      for (const skill of attachment.skills) addBody(entry, skill?.name, skill?.content);
    }
    return true;
  }
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    entry.skillCtx = emptySkillContext();
    return false;
  }
  const name = skillNameOf(record);
  if (name) addBody(entry, name, extractTextContent(record.message, 0));
  return false;
}

// API リクエスト 1 回分の固定と変動を、その日に足す
export function addSkillCost(entry, date) {
  const { sig, bodies } = entry.skillCtx;
  const names = Object.keys(bodies);
  if (!sig && names.length === 0) return;
  const day = (entry.skillCost[date] ||= { listing: {}, exec: {} });
  if (sig) day.listing[sig] = (day.listing[sig] || 0) + 1;
  for (const name of names) {
    const cost = (day.exec[name] ||= [0, 0]);
    cost[0] += bodies[name];
    cost[1] += 1;
  }
}
