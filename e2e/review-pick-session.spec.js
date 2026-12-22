import { test, expect } from '@playwright/test';

// キーボードで選んだレビュー対象（メッセージピック・Review パネルの下書き）が、
// タブを切り替えた先のセッションに持ち越されないこと。WebSocket を差し替えて 2 セッションを手で返す
const ROOT = process.cwd();
const sessionOf = (n) => ({
  id: `e2e-pick-tab-${n}`,
  type: 'readonly',
  claudeSessionId: `e2e-pick-claude-${n}`,
  projectDir: 'e2e-pick',
  name: `e2e pick ${n}`,
  cwd: ROOT,
  alive: true,
});
const A = sessionOf('a');
const B = sessionOf('b');

async function setup(page) {
  let socket;
  const saves = [];
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'load_session_history') {
        const tag = msg.sessionId === A.id ? 'A' : 'B';
        ws.send(
          JSON.stringify({
            type: 'session_history',
            bridgeSessionId: msg.sessionId,
            messages: [
              { role: 'human', uuid: `${tag}-u1`, content: `${tag} の指示`, timestamp: '2026-12-01T01:00:00Z' },
              {
                role: 'assistant',
                uuid: `${tag}-a1`,
                content: `${tag} の応答 1 行目\n\n${tag} の応答 2 行目`,
                timestamp: '2026-12-01T01:00:05Z',
              },
            ],
          }),
        );
      }
      if (msg.type === 'save_review') saves.push(msg);
      if (msg.type === 'get_review') {
        ws.send(JSON.stringify({ type: 'review_update', sessionId: msg.sessionId, items: [] }));
      }
    });
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: [A, B] }));
  return { socket, saves };
}

const openTab = async (page, s) => {
  await page.locator('.tab-name', { hasText: s.name }).first().click();
  await expect(page.locator('.chat-message.assistant', { hasText: `${s === A ? 'A' : 'B'} の応答` })).toBeVisible();
};

test('メッセージピック中にタブを切り替えるとピックを解く', async ({ page }) => {
  await setup(page);
  await openTab(page, A);
  await page.locator('.input-textarea').focus();
  await page.keyboard.press('Alt+r');
  await page.keyboard.press('1');
  await page.keyboard.press('.');
  await page.keyboard.press('2');
  await expect(page.locator('.msg-pick-hud[data-mode="line"]')).toBeVisible();

  await page.keyboard.press('Alt+Shift+j');
  await expect(page.locator('.chat-message.assistant', { hasText: 'B の応答' })).toBeVisible();
  await expect(page.locator('.msg-pick-hud')).toHaveCount(0);
  await expect(page.locator('.msg-pick-target')).toHaveCount(0);
  await expect(page.locator('.msg-line-mode')).toHaveCount(0);
});

test('Ctrl+. / Ctrl+, で次・前のタブへ移る（送信欄にフォーカスがあっても効き、文字は入らない）', async ({ page }) => {
  await setup(page);
  await openTab(page, A);
  await page.locator('.input-textarea').focus();

  await page.keyboard.press('Control+.');
  await expect(page.locator('.chat-message.assistant', { hasText: 'B の応答' })).toBeVisible();
  await expect(page.locator('.input-textarea')).toHaveValue('');

  await page.locator('.input-textarea').focus();
  await page.keyboard.press('Control+,');
  await expect(page.locator('.chat-message.assistant', { hasText: 'A の応答' })).toBeVisible();
  await expect(page.locator('.input-textarea')).toHaveValue('');

  // 先頭のタブから前へ戻るとホーム（0 番目）
  await page.keyboard.press('Control+,');
  await expect(page.locator('.home-view')).toBeVisible();
});

test('Review パネルの下書きはタブを切り替えても別セッションに持ち越さない', async ({ page }) => {
  const { saves } = await setup(page);
  await openTab(page, A);
  await page.locator('.panel-tab', { hasText: 'Review' }).click();
  await expect(page.locator('.review-draft-panel')).toBeVisible();

  // A のメッセージを選んで指摘を書く（blur させずにキーでタブを移る）
  await page.locator('.input-textarea').focus();
  await page.keyboard.press('Alt+r');
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  const panel = page.locator('.review-draft-panel');
  await expect(panel.locator('.review-draft-item-quote')).toContainText('A の応答');
  await page.keyboard.type('A への指摘');

  await page.keyboard.press('Alt+Shift+j');
  await expect(page.locator('.chat-message.assistant', { hasText: 'B の応答' })).toBeVisible();
  await expect(panel.locator('.review-draft-item-quote')).toHaveCount(0);
  await expect(panel.locator('textarea').first()).toHaveValue('');
  // 書いた指摘は元のセッション（A）へ保存され、B には保存しない
  await expect.poll(() => saves.filter((s) => s.sessionId === A.id).at(-1)?.items?.[0]?.text).toBe('A への指摘');
  expect(saves.some((s) => s.sessionId === B.id && s.items.length > 0)).toBe(false);
});

// リグレッション: 引用付きの欄が描画された時点では、まだフォーカスが指摘欄に移っていなかった
// （フォーカス移動が描画後の useEffect だったため）。引用が見えた直後に打ち始めると先頭の文字が欠け、
// 上のテストが CI でときどき「の指摘」になって落ちていた。引用が DOM に入った瞬間のフォーカス先を記録して確かめる
test('Review パネルで引用付きの欄が出た時点で、フォーカスはもうその欄にある', async ({ page }) => {
  await setup(page);
  await openTab(page, A);
  await page.locator('.panel-tab', { hasText: 'Review' }).click();
  await expect(page.locator('.review-draft-panel')).toBeVisible();

  await page.evaluate(() => {
    const { document } = globalThis;
    const panel = document.querySelector('.review-draft-panel');
    globalThis.__focusAtQuote = null;
    new globalThis.MutationObserver((records, observer) => {
      if (!panel.querySelector('.review-draft-item-quote')) return;
      globalThis.__focusAtQuote = document.activeElement?.className ?? null;
      observer.disconnect();
    }).observe(panel, { childList: true, subtree: true });
  });

  await page.locator('.input-textarea').focus();
  await page.keyboard.press('Alt+r');
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  await expect(page.locator('.review-draft-panel .review-draft-item-quote')).toContainText('A の応答');
  expect(await page.evaluate(() => globalThis.__focusAtQuote)).toContain('review-draft-item-input');
});

// リグレッション: Review パネルを開いた直後、空の指摘欄が別の欄（id 違い）に作り直されていた。
// その間に打った文字は捨てた方の欄に入って消え、diff-review.spec.js の「パネルの下書き」が CI でときどき空になっていた。
// 開いた時点の欄が、get_review の空応答を受けた後もそのまま残ることを確かめる
test('Review パネルを開いた直後の空欄は、サーバーの空応答を受けても作り直さない', async ({ page }) => {
  const { socket } = await setup(page);
  await openTab(page, A);

  await page.evaluate(() => {
    const { document } = globalThis;
    globalThis.__firstReviewInput = null;
    new globalThis.MutationObserver((records, observer) => {
      const input = document.querySelector('.review-draft-item-input');
      if (!input) return;
      globalThis.__firstReviewInput = input;
      observer.disconnect();
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.locator('.panel-tab', { hasText: 'Review' }).click();
  const input = page.locator('.review-draft-item-input');
  await expect(input).toHaveCount(1);
  // マウント時の初回実行に加えて、get_review の空応答も届けてから比べる
  socket.send(JSON.stringify({ type: 'review_update', sessionId: A.id, items: [] }));
  await page.evaluate(
    () => new Promise((r) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(r))),
  );
  await expect(input).toHaveCount(1);
  expect(await input.evaluate((el) => el === globalThis.__firstReviewInput)).toBe(true);
});
