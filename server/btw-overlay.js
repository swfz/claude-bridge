// Claude Code の `/btw`（作業を止めずに横から質問する）の回答を画面から読む。
//
// `/btw` の回答は JSONL にもファイルにも書かれず、TUI の重ね表示（オーバーレイ）にしか出ない
// （Claude Code v2.1.347 の実測）。オーバーレイは `▔`（U+2594）だけの罫線の下に、次の順で描かれる。
//
//   ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
//     /btw 前の質問            ← 過去の /btw の質問の履歴（最後の行が今の質問）
//     /btw 今の質問
//                              ← 空行
//       回答の本文（4 文字の字下げ）。回答中は `✽ Answering…`
//                              ← 空行
//     tab to browse · c to copy · f to fork · x to clear history · esc to close
//
// 回答がペインの高さを超えると見える分だけが描かれ、本文の最終行の右端に `↓`、
// フッターの先頭に `↑/↓ to scroll · ` が付く。

// 罫線は `▔` だけの行。末尾までスクロールすると罫線の中に案内が入る
// （`▔▔…▔ scroll wheel is sending arrow keys · pageup/pagedown to scroll ▔`。v2.1.347 の実測）ので、
// `▔` が 3 つ以上続いて始まる行を罫線とみなす（会話の本文に `▔` が並ぶことはまず無い）
const RULE_RE = /^\s*▔{3,}/;
const QUESTION_RE = /^ {2}\/btw (.*)$/;
const ANSWERING_RE = /^\S\s+Answering(?:…|\.\.\.)?\s*$/;
const SCROLL_MARK_RE = /\s+↓\s*$/;
// スクロールした後は本文の先頭行の右端に `↑` が付く（v2.1.347 の実測）。本文には残さない
const SCROLL_UP_MARK_RE = /\s+↑\s*$/;

// 折り返した質問の継続行をつなぐ。英数字どうしなら空白を挟み、それ以外（日本語）はそのままつなぐ
function joinWrapped(prev, next) {
  if (/[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(next)) return `${prev} ${next}`;
  return prev + next;
}

// 本文の行の字下げ（4 文字）を外す。字下げが浅い行は空白だけ外す
function stripBodyIndent(line) {
  return line.replace(/^ {1,4}/, '');
}

// 画面テキストから /btw のオーバーレイを読む。開いていなければ null。
// 戻り値: { questions, question, answer, answering, scrollable, canCopy, canFork }
export function parseBtwOverlay(screen) {
  if (typeof screen !== 'string' || !screen) return null;
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, ''));

  // 最後の ▔ 罫線より下だけを見る（会話の本文に /btw が写っているだけの画面と取り違えないため）
  let ruleIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (RULE_RE.test(lines[i])) {
      ruleIdx = i;
      break;
    }
  }
  if (ruleIdx < 0) return null;
  const rest = lines.slice(ruleIdx + 1);

  // フッターは最後の非空行で、`esc to close` を含む（その下に入力欄などが続く画面はオーバーレイではない）
  let footerIdx = rest.length - 1;
  while (footerIdx >= 0 && rest[footerIdx].trim() === '') footerIdx--;
  if (footerIdx < 0) return null;
  const footer = rest[footerIdx].trim();
  if (!/esc to close/.test(footer)) return null;

  // 罫線の直後は 2 文字字下げの `/btw ` 行（履歴）
  if (!QUESTION_RE.test(rest[0] || '')) return null;
  const questions = [];
  let i = 0;
  for (; i < footerIdx; i++) {
    const line = rest[i];
    if (line.trim() === '') break;
    const m = QUESTION_RE.exec(line);
    if (m) questions.push(m[1].trim());
    else questions[questions.length - 1] = joinWrapped(questions[questions.length - 1], line.trim());
  }

  // 質問の後の空行から、フッターの前の空行までが本文
  const body = rest.slice(i, footerIdx).map(stripBodyIndent);
  while (body.length && body[0].trim() === '') body.shift();
  while (body.length && body[body.length - 1].trim() === '') body.pop();

  let scrollable = /↑\/↓ to scroll/.test(footer);
  if (body.length && SCROLL_UP_MARK_RE.test(body[0])) {
    body[0] = body[0].replace(SCROLL_UP_MARK_RE, '');
    scrollable = true;
  }
  if (body.length && SCROLL_MARK_RE.test(body[body.length - 1])) {
    body[body.length - 1] = body[body.length - 1].replace(SCROLL_MARK_RE, '');
    scrollable = true;
  }

  const answering = body.length === 1 && ANSWERING_RE.test(body[0].trim());
  return {
    questions,
    question: questions[questions.length - 1] ?? '',
    answer: answering ? '' : body.join('\n'),
    answering,
    scrollable,
    canCopy: /\bc to copy\b/.test(footer),
    canFork: /\bf to fork\b/.test(footer),
  };
}

// ブリッジから送った本文が /btw か（先頭の空白は許す。`/btw` だけ・`/btwx` は違う）
export function isBtwCommand(text) {
  return typeof text === 'string' && /^\s*\/btw\s+\S/.test(text);
}

// /btw を送った後に画面を短い間隔で読み続けるかの判断。
// busy 中に出した /btw は status が変わらない（waitingFor が立たない）ので、送ったときから
// オーバーレイが閉じるか ttlMs たつまで読む。送った直後はまだ描かれていないので、
// 最初の「開いていない」では止めず、一度開いたのを見てから閉じたときに止める
export function createBtwWatch({ ttlMs = 3 * 60_000, now = () => Date.now() } = {}) {
  const watching = new Map(); // sessionId -> { until, seen }

  return {
    start(id) {
      watching.set(id, { until: now() + ttlMs, seen: false });
    },
    // 読んだ結果を渡す。まだ見張り続けるなら true
    observe(id, overlay) {
      const w = watching.get(id);
      if (!w) return false;
      if (overlay) w.seen = true;
      if ((!overlay && w.seen) || now() >= w.until) {
        watching.delete(id);
        return false;
      }
      return true;
    },
    isWatching(id) {
      const w = watching.get(id);
      if (!w) return false;
      if (now() >= w.until) {
        watching.delete(id);
        return false;
      }
      return true;
    },
    ids() {
      return [...watching.keys()];
    },
    clear(id) {
      watching.delete(id);
    },
  };
}

// 開いていたオーバーレイが「閉じた」と見えても、threshold 回続くまでは閉じたと扱わない。
// busy 中は status が変わらず、閉じたと扱うと見張りも止まって二度と読み直されないので、
// 1 回の読み損ね（描き直しの途中など）でカードを消さないため。
// filter の戻り値をそのまま配る。undefined は「今回は何もしない」
export function createBtwCloseFilter({ threshold = 2 } = {}) {
  const streaks = new Map(); // sessionId -> 続けて閉じて見えた回数

  return {
    filter(id, overlay, { wasOpen = false, immediate = false } = {}) {
      if (overlay || !wasOpen || immediate) {
        streaks.delete(id);
        return overlay;
      }
      const n = (streaks.get(id) ?? 0) + 1;
      if (n < threshold) {
        streaks.set(id, n);
        return undefined;
      }
      streaks.delete(id);
      return overlay;
    },
    clear(id) {
      streaks.delete(id);
    },
  };
}

// オーバーレイを閉じる Escape の連打よけ。ブリッジが Escape を送ってから cooldownMs の間は、
// 同じセッションで次の Escape を送らない。閉じてから描き直されるまでの間に読んだ古い画面
// （オーバーレイがまだ写っている）を見て 2 回目の Escape を送ると、入力欄に戻った claude に届いて
// 作業の中断になり得るため。セッションごとに 1 つ持つ
export function createBtwEscapeGuard({ cooldownMs = 1_000, now = () => Date.now() } = {}) {
  let last = -Infinity;
  return {
    // 送ってよければ時刻を記録して true
    tryEscape() {
      if (now() - last < cooldownMs) return false;
      last = now();
      return true;
    },
    // 直前の Escape からまだ待つべき時間（0 なら待たなくてよい）
    remainingMs() {
      return Math.max(0, cooldownMs - (now() - last));
    },
  };
}

// 本文を送る前に /btw のオーバーレイを閉じる手順（tmux と内蔵 PTY で共有。外との出入りは引数で渡す）。
// screen は直前に読んだ画面。開いていなければ何もしない（'none'）。開いていれば最大 3 回まで、
// 「Escape（直前にブリッジが送っていれば送らずに猶予が明けるまで待つ）→ 待つ → 読み直す」を繰り返し、
// 閉じたのを確かめたら 'closed'。それでも開いている・読めない・Escape を送れないなら 'stuck' で、
// 呼び出し側は本文を送らない（開いたままのオーバーレイに本文を入れると c / f / x / tab がホットキーとして
// 効き、f は fork になるため。安全側に倒す）。Escape は猶予（guard）をあけて送るので、1 回の呼び出しで
// 送るのは最大 2 回、待ちは最大で猶予 2 回分ほど（約 2 秒）。
// 戻り値: { state: 'none' | 'closed' | 'stuck', screen: 最後に読んだ画面 }
export async function closeBtwOverlayBeforeInput({ screen, readScreen, sendEscape, guard, closeDelayMs, sleep }) {
  if (screen == null || !parseBtwOverlay(screen)) return { state: 'none', screen };
  let last = screen;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (guard.tryEscape()) {
      try {
        await sendEscape();
      } catch (e) {
        console.error('Failed to close /btw overlay:', e.message);
        return { state: 'stuck', screen: last };
      }
      await sleep(closeDelayMs);
    } else {
      await sleep(guard.remainingMs());
    }
    try {
      last = await readScreen();
    } catch (e) {
      console.error('Failed to read screen after closing /btw overlay:', e.message);
      return { state: 'stuck', screen: null };
    }
    if (last == null) return { state: 'stuck', screen: null };
    if (!parseBtwOverlay(last)) return { state: 'closed', screen: last };
  }
  return { state: 'stuck', screen: last };
}
