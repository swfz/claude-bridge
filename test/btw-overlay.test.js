import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  parseBtwOverlay,
  isBtwCommand,
  createBtwWatch,
  createBtwCloseFilter,
  createBtwEscapeGuard,
  closeBtwOverlayBeforeInput,
} from '../server/btw-overlay.js';
import { parseChoicePrompt } from '../server/choice-prompt.js';
import { isBtwText } from '../client/src/utils/btw.js';

// 以下の画面テキストは実際の Claude Code (v2.1.347) の tmux capture-pane 出力から採った
const RULE = '▔'.repeat(155);

// 回答済み（番号付きリストの回答。f to fork が出ている）
const ANSWERED_LIST = ` ▐▛███▛█   Claude Code v2.1.347
▝▜██████▀  Haiku 5.5 · Claude Team
 ▝▝   ▝▝   /tmp/btwtest

❯ こんにちは。1+1は？一言で

● 2です。

✻ Crunched for 4s · done 14:51

${RULE}
  /btw 今日の天気の話題を一言で
  /btw 日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き

    1. 北海道：日本最北の都道府県で、広大な大地と寒冷な気候が特徴です。
    2. 青森県：本州最北端の県で、りんごの産地として知られます。
    3. 秋田県：米どころで、秋田犬の産地でもあります。
    4. 岩手県：三陸海岸と内陸の山地を持つ、面積が全国2位の県です。
    5. 宮城県：仙台を中心とした東北最大の都市圏があり、牛タンで有名です。
    6. 山形県：さくらんぼや米沢牛など、農産物と食文化が豊かです。
    7. 新潟県：米と日本酒の産地で、豪雪地帯としても知られます。
    8. 福島県：会津と浜通りに地域が分かれ、桃などの果物の産地です。
    9. 栃木県：日光の社寺や、いちごの生産で知られます。
    10. 群馬県：草津温泉などの温泉地があり、内陸性の気候です。

    ※県庁所在地の緯度を基準に並べました。県内で最も北の地点で並べると、順番が一部変わります。

  tab to browse · c to copy · f to fork · x to clear history · esc to close
`;

// 回答中
const ANSWERING = `❯ こんにちは。1+1は？一言で

● 2です。

✻ Crunched for 4s · done 14:51

${RULE}
  /btw 今日の天気の話題を一言で
  /btw 日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き

    ✽ Answering…

  tab to browse · x to clear history · esc to close
`;

// 回答済み・短い（f to fork が出ていない）
const SHORT = `● 2です。

${RULE}
  /btw 今日の天気の話題を一言で
  /btw 日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き

    今日の天気は、確認できる情報がないため分かりません。

  tab to browse · c to copy · x to clear history · esc to close
`;

// スクロールが要る長い回答（50 行のペイン全体）
const LONG_SCROLL = [
  ...Array.from({ length: 7 }, (_, i) => `  ${394 + i}`),
  '',
  '✻ Baked for 9s · done 14:54',
  RULE,
  '  /btw 今日の天気の話題を一言で',
  '  /btw 日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き',
  '  /btw 富士山の高さは？一言で',
  '  /btw 琵琶湖は何県？一言で',
  '  /btw 1から70まで1行に1つずつ書き出して（省略しない）',
  '',
  ...Array.from({ length: 31 }, (_, i) => `    ${i + 1}`),
  `    32${' '.repeat(151)}↓`,
  '',
  '  ↑/↓ to scroll · tab to browse · c to copy · f to fork · x to clear history · esc to close',
].join('\n');

// 120x30 のペインで 1〜60 の回答をスクロールした画面（v2.1.347 の実測。罫線より下だけ）。
// 先頭の行の右端に ↑、最終行の右端に ↓ が付き、末尾まで行くと罫線の中に案内が入る
const PAD = ' '.repeat(100);
function scrollScreen({ rule = RULE, from, to, up, down }) {
  const body = [];
  for (let n = from; n <= to; n++) {
    let line = `    ${n}`;
    if (n === from && up) line += `${PAD}↑`;
    if (n === to && down) line += `${PAD}↓`;
    body.push(line);
  }
  return [
    ' ▐▛███▛█   Claude Code v2.1.347',
    '',
    rule,
    '  /btw 1から60まで1行に1つずつ書き出して（省略しない）',
    '',
    ...body,
    '',
    '  ↑/↓ to scroll · c to copy · f to fork · esc to close',
  ].join('\n');
}
const SCROLL_TOP = scrollScreen({ from: 1, to: 16, down: true });
const SCROLL_MIDDLE = scrollScreen({ from: 19, to: 34, up: true, down: true });
const SCROLL_END = scrollScreen({
  rule: `${'▔'.repeat(52)} scroll wheel is sending arrow keys · pageup/pagedown to scroll ▔`,
  from: 45,
  to: 60,
  up: true,
});

describe('parseBtwOverlay', () => {
  it('回答済みのオーバーレイから質問の履歴・今の質問・字下げを外した本文を読む', () => {
    const o = parseBtwOverlay(ANSWERED_LIST);
    assert.deepEqual(o.questions, [
      '今日の天気の話題を一言で',
      '日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き',
    ]);
    assert.equal(o.question, '日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き');
    const lines = o.answer.split('\n');
    assert.equal(lines[0], '1. 北海道：日本最北の都道府県で、広大な大地と寒冷な気候が特徴です。');
    assert.equal(lines[9], '10. 群馬県：草津温泉などの温泉地があり、内陸性の気候です。');
    // 本文の中の空行は残す
    assert.equal(lines[10], '');
    assert.match(lines[11], /^※県庁所在地/);
    assert.equal(lines.length, 12);
    assert.equal(o.answering, false);
    assert.equal(o.scrollable, false);
    assert.equal(o.canCopy, true);
    assert.equal(o.canFork, true);
  });

  it('回答中は answering で本文は空', () => {
    const o = parseBtwOverlay(ANSWERING);
    assert.equal(o.answering, true);
    assert.equal(o.answer, '');
    assert.equal(o.question, '日本の都道府県を北から10個、箇条書きで。それぞれ一言説明付き');
    assert.equal(o.canCopy, false);
    assert.equal(o.canFork, false);
  });

  it('回答中の記号が別の文字でも回答中と読む', () => {
    for (const mark of ['*', '✢', '·', '✻']) {
      const o = parseBtwOverlay(ANSWERING.replace('✽', mark));
      assert.equal(o.answering, true, mark);
    }
  });

  it('短い回答（f to fork なし）', () => {
    const o = parseBtwOverlay(SHORT);
    assert.equal(o.answer, '今日の天気は、確認できる情報がないため分かりません。');
    assert.equal(o.canCopy, true);
    assert.equal(o.canFork, false);
    assert.equal(o.scrollable, false);
  });

  it('スクロールが要る回答は見える分だけ読み、末尾の ↓ を外して scrollable にする', () => {
    const o = parseBtwOverlay(LONG_SCROLL);
    assert.equal(o.questions.length, 5);
    assert.equal(o.question, '1から70まで1行に1つずつ書き出して（省略しない）');
    const lines = o.answer.split('\n');
    assert.equal(lines.length, 32);
    assert.equal(lines[0], '1');
    assert.equal(lines[31], '32');
    assert.equal(o.scrollable, true);
  });

  it('↓ が無くてもフッターに ↑/↓ to scroll があれば scrollable', () => {
    const o = parseBtwOverlay(LONG_SCROLL.replace(/\s+↓/, ''));
    assert.equal(o.scrollable, true);
  });

  it('スクロールした画面: 先頭行の ↑ と最終行の ↓ を外して読む', () => {
    const numbers = (o) => o.answer.split('\n').map(Number);
    const top = parseBtwOverlay(SCROLL_TOP);
    assert.deepEqual(
      numbers(top),
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
    assert.equal(top.scrollable, true);

    const middle = parseBtwOverlay(SCROLL_MIDDLE);
    assert.deepEqual(
      numbers(middle),
      Array.from({ length: 16 }, (_, i) => i + 19),
    );
    assert.equal(middle.question, '1から60まで1行に1つずつ書き出して（省略しない）');
    assert.equal(middle.scrollable, true);
  });

  it('末尾までスクロールして罫線の中に案内が入っても読む', () => {
    const o = parseBtwOverlay(SCROLL_END);
    assert.deepEqual(
      o.answer.split('\n').map(Number),
      Array.from({ length: 16 }, (_, i) => i + 45),
    );
    assert.equal(o.question, '1から60まで1行に1つずつ書き出して（省略しない）');
    assert.equal(o.scrollable, true);
    assert.equal(o.canFork, true);
  });

  it('▔ が 2 つしか続かない行は罫線とみなさない', () => {
    assert.equal(parseBtwOverlay(SHORT.replace(RULE, '▔▔ 見出し')), null);
  });

  it('折り返した質問の継続行は直前の質問につなぐ', () => {
    const screen = `${RULE}\n  /btw 長い質問の前半\n  後半です\n  /btw what is the\n  answer\n\n    答え\n\n  tab to browse · esc to close\n`;
    const o = parseBtwOverlay(screen);
    assert.deepEqual(o.questions, ['長い質問の前半後半です', 'what is the answer']);
    assert.equal(o.answer, '答え');
  });

  it('オーバーレイでない画面は null', () => {
    assert.equal(parseBtwOverlay(''), null);
    assert.equal(parseBtwOverlay(null), null);
    assert.equal(parseBtwOverlay('❯ こんにちは\n\n● 2です。\n'), null);
  });

  it('会話の本文に /btw やフッターの文言が写っているだけ（下に入力欄が続く）なら null', () => {
    const screen = `● 例: 次のように出ます

${RULE}
  /btw 質問

    答え

  tab to browse · esc to close

${'─'.repeat(80)}
❯
${'─'.repeat(80)}
  ? for shortcuts
`;
    assert.equal(parseBtwOverlay(screen), null);
  });

  it('罫線の直後が /btw の行でなければ null', () => {
    const screen = `${RULE}\n  何か別のパネル\n\n    本文\n\n  esc to close\n`;
    assert.equal(parseBtwOverlay(screen), null);
  });

  it('フッターに esc to close が無ければ null', () => {
    assert.equal(parseBtwOverlay(SHORT.replace(' · esc to close', '')), null);
  });

  it('▔ の罫線が無ければ null', () => {
    assert.equal(parseBtwOverlay(SHORT.replace(RULE, '─'.repeat(80))), null);
  });

  it('選択肢プロンプトには誤認されない', () => {
    for (const screen of [ANSWERED_LIST, ANSWERING, SHORT, LONG_SCROLL, SCROLL_TOP, SCROLL_MIDDLE, SCROLL_END]) {
      assert.equal(parseChoicePrompt(screen), null);
    }
  });
});

describe('isBtwCommand', () => {
  it('/btw の後に質問がある本文だけ真', () => {
    assert.equal(isBtwCommand('/btw 天気は？'), true);
    assert.equal(isBtwCommand('  /btw 天気は？\r'), true);
    assert.equal(isBtwCommand('/btw'), false);
    assert.equal(isBtwCommand('/btw   \r'), false);
    assert.equal(isBtwCommand('/btwx 天気'), false);
    assert.equal(isBtwCommand('天気 /btw は？'), false);
    assert.equal(isBtwCommand(undefined), false);
  });
});

describe('isBtwText（クライアント）', () => {
  it('サーバーの isBtwCommand と同じ判定をする', () => {
    for (const text of [
      '/btw 天気は？',
      '  /btw 天気は？\r',
      '/btw',
      '/btw   \r',
      '/btwx 天気',
      '天気 /btw は？',
      undefined,
    ]) {
      assert.equal(isBtwText(text), isBtwCommand(text), String(text));
    }
  });
});

describe('createBtwWatch', () => {
  const clock = () => {
    let t = 1000;
    return { now: () => t, advance: (ms) => (t += ms) };
  };

  it('送った直後の「開いていない」では止めず、一度開いたのを見てから閉じたら止める', () => {
    const c = clock();
    const w = createBtwWatch({ ttlMs: 10_000, now: c.now });
    w.start('a');
    assert.equal(w.observe('a', null), true);
    assert.equal(w.observe('a', { question: 'q' }), true);
    assert.equal(w.observe('a', { question: 'q' }), true);
    assert.equal(w.observe('a', null), false);
    assert.equal(w.isWatching('a'), false);
    assert.deepEqual(w.ids(), []);
  });

  it('ttlMs たったら止める', () => {
    const c = clock();
    const w = createBtwWatch({ ttlMs: 10_000, now: c.now });
    w.start('a');
    w.start('b');
    c.advance(9_999);
    assert.equal(w.isWatching('a'), true);
    assert.equal(w.observe('a', { question: 'q' }), true);
    c.advance(1);
    assert.equal(w.observe('a', { question: 'q' }), false);
    assert.equal(w.isWatching('b'), false);
    assert.deepEqual(w.ids(), []);
  });

  it('start し直すと期限と「開いたのを見た」を戻す', () => {
    const c = clock();
    const w = createBtwWatch({ ttlMs: 10_000, now: c.now });
    w.start('a');
    w.observe('a', { question: 'q' });
    w.start('a');
    assert.equal(w.observe('a', null), true);
  });

  it('見張っていないセッションと clear したセッションは false', () => {
    const w = createBtwWatch();
    assert.equal(w.observe('x', null), false);
    assert.equal(w.isWatching('x'), false);
    w.start('x');
    assert.deepEqual(w.ids(), ['x']);
    w.clear('x');
    assert.equal(w.isWatching('x'), false);
  });
});

describe('createBtwCloseFilter', () => {
  const open = { question: 'q' };

  it('開いていたものが閉じて見えても、2 回続くまでは何もしない', () => {
    const f = createBtwCloseFilter({ threshold: 2 });
    assert.equal(f.filter('a', null, { wasOpen: true }), undefined);
    assert.equal(f.filter('a', null, { wasOpen: true }), null);
  });

  it('間に開いた読みが挟まれば数え直す', () => {
    const f = createBtwCloseFilter({ threshold: 2 });
    assert.equal(f.filter('a', null, { wasOpen: true }), undefined);
    assert.equal(f.filter('a', open, { wasOpen: true }), open);
    assert.equal(f.filter('a', null, { wasOpen: true }), undefined);
    f.clear('a');
    assert.equal(f.filter('a', null, { wasOpen: true }), undefined);
  });

  it('開いていなかった・ブリッジが閉じた直後（immediate）はそのまま返す', () => {
    const f = createBtwCloseFilter();
    assert.equal(f.filter('a', null), null);
    assert.equal(f.filter('a', null, { wasOpen: true, immediate: true }), null);
    assert.equal(f.filter('a', open), open);
  });
});

describe('createBtwEscapeGuard', () => {
  it('Escape を送ってから cooldownMs の間は次の Escape を送らせない', () => {
    let t = 0;
    const g = createBtwEscapeGuard({ cooldownMs: 1000, now: () => t });
    assert.equal(g.remainingMs(), 0);
    assert.equal(g.tryEscape(), true);
    assert.equal(g.remainingMs(), 1000);
    t = 400;
    assert.equal(g.tryEscape(), false);
    assert.equal(g.remainingMs(), 600);
    t = 1000;
    assert.equal(g.tryEscape(), true);
  });
});

describe('closeBtwOverlayBeforeInput', () => {
  const IDLE = '❯ ';
  // 時計を進める sleep と、Escape を何回目で閉じるかを決められる画面
  function setup({ closeAfter = 1, last = -Infinity } = {}) {
    let t = 0;
    const guard = createBtwEscapeGuard({ cooldownMs: 1000, now: () => t });
    if (last !== -Infinity) {
      t = last;
      guard.tryEscape();
    }
    let screen = SHORT;
    let escapes = 0;
    const log = [];
    return {
      log,
      args: {
        screen,
        readScreen: async () => {
          log.push('read');
          return screen;
        },
        sendEscape: async () => {
          escapes++;
          log.push('esc');
          if (closeAfter > 0 && escapes >= closeAfter) screen = IDLE;
        },
        guard,
        closeDelayMs: 300,
        sleep: async (ms) => {
          log.push(`sleep ${ms}`);
          t += ms;
        },
      },
    };
  }

  it('開いていなければ何もしない', async () => {
    const { args, log } = setup();
    assert.equal((await closeBtwOverlayBeforeInput({ ...args, screen: IDLE })).state, 'none');
    assert.equal((await closeBtwOverlayBeforeInput({ ...args, screen: null })).state, 'none');
    assert.deepEqual(log, []);
  });

  it('Escape → 閉じる遅延 → 読み直して閉じたのを確かめる', async () => {
    const { args, log } = setup();
    const r = await closeBtwOverlayBeforeInput(args);
    assert.deepEqual(r, { state: 'closed', screen: IDLE });
    assert.deepEqual(log, ['esc', 'sleep 300', 'read']);
  });

  it('猶予中なら Escape を送らず猶予が明けるまで待ち、まだ開いていれば Escape を送る', async () => {
    const { args, log } = setup({ last: 0 });
    const r = await closeBtwOverlayBeforeInput(args);
    assert.equal(r.state, 'closed');
    assert.deepEqual(log, ['sleep 1000', 'read', 'esc', 'sleep 300', 'read']);
  });

  it('閉じなければ Escape は 2 回までで、本文を送らない（stuck）', async () => {
    const { args, log } = setup({ closeAfter: 0 });
    const r = await closeBtwOverlayBeforeInput(args);
    assert.equal(r.state, 'stuck');
    assert.deepEqual(log, ['esc', 'sleep 300', 'read', 'sleep 700', 'read', 'esc', 'sleep 300', 'read']);
  });

  it('Escape を送れない・読み直せないときは stuck', async () => {
    const a = setup();
    a.args.sendEscape = async () => {
      throw new Error('boom');
    };
    assert.equal((await closeBtwOverlayBeforeInput(a.args)).state, 'stuck');
    const b = setup();
    b.args.readScreen = async () => {
      throw new Error('boom');
    };
    assert.equal((await closeBtwOverlayBeforeInput(b.args)).state, 'stuck');
    const c = setup();
    c.args.readScreen = async () => null;
    assert.equal((await closeBtwOverlayBeforeInput(c.args)).state, 'stuck');
  });
});
