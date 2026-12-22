import { test, expect } from '@playwright/test';

const SHOTS = process.env.E2E_SHOT_DIR;

// 検索は本物のサーバー（fixture の JSONL）に通し、開く要求だけは止める（本物の tmux を触らないため）
async function openHome(page) {
  const sent = [];
  await page.addInitScript(() => localStorage.setItem('showHome', 'true'));
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      sent.push(msg);
      if (msg.type !== 'open_session_by_id') server.send(raw);
    });
  });
  await page.goto('/');
  await expect(page.locator('.home-row').first()).toBeVisible();
  return {
    opens: () => sent.filter((m) => m.type === 'open_session_by_id').map((m) => m.claudeSessionId),
    searches: () => sent.filter((m) => m.type === 'search_sessions').map((m) => m.query),
  };
}

const dialogOf = (page) => page.locator('dialog.session-search');
const inputOf = (page) => page.locator('.session-search-input');
const rowsOf = (page) => page.locator('.session-search-row');
const statusOf = (page) => page.locator('.session-search-status');

async function shoot(page, name) {
  if (!SHOTS) return;
  await page.screenshot({ path: `${SHOTS}/${name}-dark.png` });
  await page.locator('body').evaluate((b) => b.classList.add('light-mode'));
  await page.screenshot({ path: `${SHOTS}/${name}-light.png` });
  await page.locator('body').evaluate((b) => b.classList.remove('light-mode'));
}

test('チャットの上に Ctrl+Shift+F で開き、Esc で閉じると元の画面と送信欄に戻る', async ({ page }) => {
  await openHome(page);
  await page.locator('.home-row').first().click();
  const sendBox = page.locator('.input-textarea');
  await sendBox.fill('書きかけ');

  await page.keyboard.press('Control+Shift+F');
  await expect(inputOf(page)).toBeFocused();
  await page.keyboard.type('fixture');
  await expect(rowsOf(page).first()).toBeVisible();
  await expect(rowsOf(page).locator('mark').first()).toHaveText(/fixture/i);
  // 後ろはチャットのまま。後ろの画面のキー操作は動かない
  await expect(page.locator('.chat-view')).toHaveCount(1);
  await page.keyboard.press('Alt+0');
  await page.keyboard.press('Alt+r');
  await expect(page.locator('.chat-view')).toHaveCount(1);
  await expect(page.locator('.msg-pick-hud')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialogOf(page)).toHaveCount(0);
  await expect(sendBox).toBeFocused();
  await expect(sendBox).toHaveValue('書きかけ');

  // 前の検索語が選択済みで、そのまま打つと置き換わる
  await page.keyboard.press('Control+Shift+F');
  await expect(inputOf(page)).toHaveValue('fixture');
  await page.keyboard.type('ヘルス');
  await expect(inputOf(page)).toHaveValue('ヘルス');
});

test('ホームの検索欄は一覧の絞り込みだけで、Enter かアイコンでその語の検索を開く', async ({ page }) => {
  const { opens, searches } = await openHome(page);
  const home = page.locator('.home-search');
  await home.press('Enter');
  await expect(dialogOf(page)).toHaveCount(0);
  await home.fill('fixture');
  await expect(dialogOf(page)).toHaveCount(0);
  expect(searches()).toEqual([]);

  await home.press('Enter');
  await expect(inputOf(page)).toHaveValue('fixture');
  await expect(rowsOf(page).first()).toBeVisible();
  // 開くのに使った Enter では、結果を開かない
  expect(opens()).toEqual([]);

  // 枠の外のクリックと × で閉じる
  await page.mouse.click(5, 5);
  await expect(dialogOf(page)).toHaveCount(0);
  await page.locator('.home-search-content').click();
  await expect(dialogOf(page)).toBeVisible();
  await page.locator('.session-search-close').click();
  await expect(dialogOf(page)).toHaveCount(0);
});

test('結果を選ぶと前後のやり取りが出て、Enter でそのセッションを開く要求を送る', async ({ page }) => {
  const { opens } = await openHome(page);
  await page.keyboard.press('Control+Shift+F');
  const size = () => dialogOf(page).evaluate((el) => [el.offsetTop, el.offsetWidth, el.offsetHeight]);
  const emptySize = await size();
  // 複数の fixture に当たる語
  await page.keyboard.type('の');
  const rows = rowsOf(page);
  await expect(rows.nth(2)).toBeVisible();
  const ids = await rows.evaluateAll((els) => els.map((el) => el.dataset.session));
  const selected = page.locator('.session-search-row.selected');
  await expect(selected).toHaveAttribute('data-session', ids[0]);

  // 先頭より上へは行かない
  await page.keyboard.press('Control+Shift+K');
  await expect(selected).toHaveAttribute('data-session', ids[0]);
  await page.keyboard.press('Control+Shift+J');
  await expect(selected).toHaveAttribute('data-session', ids[1]);
  await page.keyboard.press('Control+Shift+K');
  await expect(selected).toHaveAttribute('data-session', ids[0]);

  // 右に当たった発言と前後が出る。結果や選択が変わってもモーダルの大きさは変わらない
  const context = page.locator('.session-search-context');
  await expect(context.locator('.session-search-message.hit mark').first()).toHaveText('の');
  // 当たった部分は、左の一覧でも右の本文でも下地の色で分かる
  for (const mark of [rows.locator('mark').first(), context.locator('mark').first()]) {
    await expect(mark).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  const firstText = await context.innerText();
  await page.keyboard.press('ArrowDown');
  await expect(selected).toHaveAttribute('data-session', ids[1]);
  await expect(context.locator('.session-search-message.hit').first()).toBeVisible();
  expect(await context.innerText()).not.toBe(firstText);
  expect(await size()).toEqual(emptySize);
  await shoot(page, 'search-modal');

  // ポインタを載せた行に選択が移る
  await rows.nth(2).hover();
  await expect(selected).toHaveAttribute('data-session', ids[2]);

  // 打ち直した直後の Enter では、前の語の結果を開かない
  await inputOf(page).press('End');
  await page.keyboard.type('ログ');
  await page.keyboard.press('Enter');
  expect(opens()).toEqual([]);

  await inputOf(page).fill('の');
  await expect(rows.nth(2)).toBeVisible();
  await expect(statusOf(page)).toHaveText(/件$/);
  await expect(selected).toHaveAttribute('data-session', ids[0]);
  await page.keyboard.press('Control+Shift+J');
  await page.keyboard.press('Enter');
  await expect.poll(opens).toEqual([ids[1]]);
  await expect(dialogOf(page)).toHaveCount(0);
});

test('クリックでも開く要求を送る。当たらない語は 0 件と出す', async ({ page }) => {
  const { opens } = await openHome(page);
  await page.keyboard.press('Control+Shift+F');
  await page.keyboard.type('どこにも出てこない語');
  await expect(statusOf(page)).toHaveText('0 件');
  await inputOf(page).fill('fixture');
  await rowsOf(page).first().click();
  await expect.poll(opens).toHaveLength(1);
  expect(opens()[0]).toMatch(/^e2e-fixture-session-\d$/);
});

test('共有モードにすると、検索中でもセンシティブ指定のセッションを隠す', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem('homeSensitiveSessions', JSON.stringify(['e2e-fixture-session-1'])),
  );
  await openHome(page);
  await page.keyboard.press('Control+Shift+F');
  await page.keyboard.type('の');
  const secret = page.locator('.session-search-row[data-session="e2e-fixture-session-1"]');
  await expect(secret).toBeVisible();
  await page.keyboard.press('Alt+Shift+S');
  await expect(secret).toHaveCount(0);
  await expect(statusOf(page)).toContainText('共有モード');
});

test('狭い画面でもはみ出さず、長い検索語でも応答が返る', async ({ page }) => {
  await openHome(page);
  await page.keyboard.press('Control+Shift+F');
  await inputOf(page).fill('fixture '.repeat(40));
  await expect(statusOf(page)).toHaveText(/件$/);
  for (const [width, height] of [
    [1280, 720],
    [900, 600],
    [480, 700],
  ]) {
    await page.setViewportSize({ width, height });
    const box = await dialogOf(page).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  }
});

test('右側の本文をクリックした後も、キーで選んで開ける', async ({ page }) => {
  const { opens } = await openHome(page);
  await page.locator('.home-row').first().click();
  await page.keyboard.press('Control+Shift+F');
  await page.keyboard.type('の');
  await expect(rowsOf(page).nth(1)).toBeVisible();
  await expect(statusOf(page)).toHaveText(/件$/);
  const id = await rowsOf(page).nth(1).getAttribute('data-session');
  await page.locator('.session-search-message').first().click();
  // 後ろの画面のキー操作は動かない
  await page.keyboard.press('Alt+0');
  await expect(page.locator('.chat-view')).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(opens).toEqual([id]);
});

test('枠の外のクリックで閉じても、送信欄にフォーカスが戻る', async ({ page }) => {
  await openHome(page);
  await page.locator('.home-row').first().click();
  const sendBox = page.locator('.input-textarea');
  await sendBox.click();
  await page.keyboard.press('Control+Shift+F');
  await expect(dialogOf(page)).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(dialogOf(page)).toHaveCount(0);
  await expect(sendBox).toBeFocused();
});

test('セッション ID を貼るとそのセッションが一番上に出て、Enter で開ける', async ({ page }) => {
  const { opens } = await openHome(page);
  await page.keyboard.press('Control+Shift+F');
  await inputOf(page).fill('e2e-fixture-session-2');
  await expect(statusOf(page)).toHaveText(/件$/);
  await expect(rowsOf(page).first()).toHaveAttribute('data-session', 'e2e-fixture-session-2');
  await expect(rowsOf(page).first().locator('.session-search-id')).toBeVisible();
  await expect(page.locator('.session-search-message').first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect.poll(opens).toEqual(['e2e-fixture-session-2']);
});
