import { test, expect } from '@playwright/test';

// /btw の回答カード（.btw-overlay）。回答は TUI の重ね表示にしか出ず、fixture サーバーでは
// claude を動かせないので、WebSocket をこのテストで丸ごと差し替えてサーバーからのメッセージを手で流す
// （HTML / JS は fixture サーバーから配信される。working-indicator.spec.js と同じ作法）
const SESSION = {
  id: 'e2e-btw-tab',
  type: 'tmux',
  name: 'e2e btw',
  cwd: '/home/e2e/btw-project',
  alive: true,
  status: 'idle',
  waitingFor: null,
};

const ANSWERED = {
  questions: ['前の質問', 'このリポジトリのテストはどう動かす？'],
  question: 'このリポジトリのテストはどう動かす？',
  answer: 'pnpm test で Vitest が動きます。\nE2E は pnpm test:e2e です。',
  answering: false,
  scrollable: false,
  canCopy: true,
  canFork: false,
};

async function open(page) {
  await page.addInitScript((id) => {
    localStorage.setItem('showHome', 'false');
    localStorage.setItem('activeSessionId', id);
  }, SESSION.id);
  const received = [];
  let socket;
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((data) => {
      try {
        received.push(JSON.parse(data));
      } catch {
        // 文字列以外は無視
      }
    });
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  const send = (msg) => socket.send(JSON.stringify(msg));
  send({ type: 'session_list', sessions: [SESSION] });
  await expect(page.locator('.input-bar')).toBeVisible();
  return { send, received };
}

async function rects(page) {
  return page.evaluate(() => {
    const r = (sel) => {
      const b = globalThis.document.querySelector(sel)?.getBoundingClientRect();
      return b ? { top: b.top, height: b.height } : null;
    };
    return { header: r('.app-header'), input: r('.input-bar') };
  });
}

test.describe('/btw の回答カード', () => {
  test('質問と回答を出し、閉じるで Escape を送る。出し入れでトップバーと入力欄は動かない', async ({ page }) => {
    const { send, received } = await open(page);
    const before = await rects(page);

    send({ type: 'btw_overlay', sessionId: SESSION.id, overlay: ANSWERED });
    const card = page.locator('.btw-overlay');
    await expect(card).toContainText('/btw');
    await expect(card.locator('.btw-overlay-question')).toHaveText(ANSWERED.question);
    await expect(card.locator('.btw-overlay-body')).toHaveText(ANSWERED.answer);
    // 短い回答ではスクロールの操作は出さない
    await expect(card.locator('.btw-overlay-scroll')).toHaveCount(0);
    // 本文は改行を保ったプレーンテキスト
    const ws = await card.locator('.btw-overlay-body').evaluate((el) => globalThis.getComputedStyle(el).whiteSpace);
    expect(ws).toBe('pre-wrap');

    const shown = await rects(page);
    expect(shown).toEqual(before);

    // ダブルクリックしても Escape は 1 回だけ（カードが更新されるまでボタンを止める）
    const close = card.getByRole('button', { name: /閉じる/ });
    await close.dblclick();
    await expect(close).toBeDisabled();
    await expect
      .poll(() => received.find((m) => m.type === 'btw_overlay_key'))
      .toEqual({ type: 'btw_overlay_key', sessionId: SESSION.id, keys: ['Escape'] });
    expect(received.filter((m) => m.type === 'btw_overlay_key')).toHaveLength(1);

    send({ type: 'btw_overlay', sessionId: SESSION.id, overlay: null });
    await expect(card).toHaveCount(0);
    expect(await rects(page)).toEqual(before);
  });

  test('idle 中の /btw（dialog open で選択肢なし）では「読み取れませんでした」のカードを出さない', async ({ page }) => {
    const { send } = await open(page);
    send({ type: 'session_list', sessions: [{ ...SESSION, status: 'waiting', waitingFor: 'dialog open' }] });
    send({ type: 'btw_overlay', sessionId: SESSION.id, overlay: ANSWERED });
    send({ type: 'choice_prompt', sessionId: SESSION.id, prompt: null, waitingFor: 'dialog open' });
    await expect(page.locator('.btw-overlay')).toBeVisible();
    await expect(page.locator('.choice-prompt')).toHaveCount(0);

    // 閉じたら従来どおり（dialog open が残っていれば注意のカードを出す）
    send({ type: 'btw_overlay', sessionId: SESSION.id, overlay: null });
    await expect(page.locator('.btw-overlay')).toHaveCount(0);
    await expect(page.locator('.choice-prompt')).toHaveCount(1);
  });

  test('回答中は「回答中…」、長い回答はスクロールのボタンで ↑ / ↓ を送る', async ({ page }) => {
    const { send, received } = await open(page);
    send({ type: 'btw_overlay', sessionId: SESSION.id, overlay: { ...ANSWERED, answer: '', answering: true } });
    const card = page.locator('.btw-overlay');
    await expect(card.locator('.btw-overlay-body')).toHaveText('回答中…');

    const long = Array.from({ length: 40 }, (_, i) => String(i + 1)).join('\n');
    send({ type: 'btw_overlay', sessionId: SESSION.id, overlay: { ...ANSWERED, answer: long, scrollable: true } });
    await expect(card.locator('.btw-overlay-note')).toContainText('見えている分だけ表示');
    // カードは画面の高さの半分までで、本文はカードの中でスクロールする
    const cardBox = await card.boundingBox();
    expect(cardBox.height).toBeLessThanOrEqual(page.viewportSize().height * 0.45 + 1);

    await card.getByRole('button', { name: '下へスクロール' }).click();
    await expect(card.getByRole('button', { name: '上へスクロール' })).toBeDisabled();
    // スクロールした画面が届いたらボタンが戻る
    send({
      type: 'btw_overlay',
      sessionId: SESSION.id,
      overlay: { ...ANSWERED, answer: long.replace(/^1\n2\n3\n/, ''), scrollable: true },
    });
    await expect(card.getByRole('button', { name: '上へスクロール' })).toBeEnabled();
    await card.getByRole('button', { name: '上へスクロール' }).click();
    await expect
      .poll(() => received.filter((m) => m.type === 'btw_overlay_key').map((m) => m.keys[0]))
      .toEqual(['Down', 'Up']);
  });

  test('/btw の送信はチャットに自分の発言として足さない', async ({ page }) => {
    const { received } = await open(page);
    const textarea = page.locator('.input-textarea');
    await textarea.fill('/btw 横からの質問');
    await textarea.press('Escape'); // 補完を畳む
    await textarea.press('Enter');
    await expect.poll(() => received.find((m) => m.type === 'input')?.text).toBe('/btw 横からの質問\r');
    await expect(page.locator('.chat-message.human')).toHaveCount(0);
  });
});
