// Claude Code の vim モード（editorMode: "vim"）対策。
// 入力欄が NORMAL モードのままだと、ブリッジから送った本文が vim のコマンドとして解釈され、
// 入力欄に入らず送信もされない（Esc が届いた後などに起きる）。送る前に画面で判定し、
// NORMAL なら `i` で INSERT に戻してから送る。
import { readFile } from 'fs/promises';
import os from 'os';
import path from 'path';

const RULE_RE = /^─{10,}$/;

// 入力欄（罫線 2 本に挟まれた `❯` の行）とその下のフッターを切り出す。見えなければ null
function splitInputBox(screen) {
  const lines = String(screen ?? '')
    .split('\n')
    .map((l) => l.trimEnd());
  const rules = [];
  lines.forEach((l, i) => {
    if (RULE_RE.test(l.trim())) rules.push(i);
  });
  if (rules.length < 2) return null;
  const bottom = rules[rules.length - 1];
  const top = rules[rules.length - 2];
  const box = lines.slice(top + 1, bottom);
  if (!box.some((l) => l.startsWith('❯'))) return null;
  return { box, footer: lines.slice(bottom + 1).join('\n') };
}

// 画面テキストから「入力欄が NORMAL モードか」を判定する純粋関数。
// INSERT モードではフッター（入力欄の下の罫線より後ろ）に `-- INSERT --` が出て、
// NORMAL モードでは何も出ない。入力欄（罫線 2 本に挟まれた `❯` の行）が見えないとき
// （選択肢プロンプト・モーダル表示中など）は判定できないので false を返す
export function isVimNormalMode(screen) {
  const parts = splitInputBox(screen);
  if (!parts) return false;
  const { footer } = parts;
  if (!footer.trim()) return false;
  return !footer.includes('-- INSERT --');
}

// 入力欄の下に `-- INSERT --` が出ているか。会話の本文に写った同じ文字列は数えない
export function hasInsertIndicator(screen) {
  return (splitInputBox(screen)?.footer ?? '').includes('-- INSERT --');
}

// 更新直後の起動で `-- INSERT --` の行に代わりに出るお知らせ（v2.1.356 で確認）。
// 出ている間は INSERT でも NORMAL でもモードの表示が無い
const UPDATE_NOTICE_RE = /updated to \d+\.\d+\.\d+/;

export function hasUpdateNotice(screen) {
  return UPDATE_NOTICE_RE.test(splitInputBox(screen)?.footer ?? '');
}

// `i` を送る前後の入力欄を比べ、`i` が文字として打ち込まれたか（＝実は INSERT だったか）を返す純粋関数。
// NORMAL なら `i` で入力欄は変わらない。INSERT なら 1 文字増え、空欄の例文（Try "..."）は `i` だけに置き換わる。
// 折り返しの位置が変わり得るので空白は無視して比べる。それ以外の変わり方（人の入力と重なった等）は偽
export function wasInsertKeyTyped(before, after) {
  const text = (screen) => splitInputBox(screen)?.box.join('').replace(/\s/g, '').replace(/^❯/, '');
  const a = text(before);
  const b = text(after);
  if (a === undefined || b === undefined || a === b) return false;
  if (b === 'i') return true;
  if (b.length !== a.length + 1) return false;
  for (let k = 0; k < b.length; k++) {
    if (b[k] === 'i' && b.slice(0, k) + b.slice(k + 1) === a) return true;
  }
  return false;
}

const CONFIG_TTL_MS = 30_000;
let cache = null;

// ~/.claude/settings.json か ~/.claude.json の editorMode が "vim" か。30 秒キャッシュ。
// vim モードでなければ `-- INSERT --` は出ないので、これが偽なら画面判定はしない
// （判定すると、通常モードで `i` を打ち込んでしまう）
export async function isVimEditorEnabled({ home = os.homedir(), now = Date.now() } = {}) {
  if (cache && cache.home === home && now - cache.at < CONFIG_TTL_MS) return cache.value;
  let value = false;
  for (const file of [path.join(home, '.claude', 'settings.json'), path.join(home, '.claude.json')]) {
    try {
      const json = JSON.parse(await readFile(file, 'utf-8'));
      if (json?.editorMode === 'vim') {
        value = true;
        break;
      }
    } catch {
      // 無い・壊れているファイルは vim 設定なしとみなす
    }
  }
  cache = { home, at: now, value };
  return value;
}

export function clearVimEditorCache() {
  cache = null;
}
