import { test, expect } from '@playwright/test';

// 形式のずれ（server/format-drift.js）の通知。WebSocket を差し替えて format_drift を手で流し、
// トップバーのアイコン・ポップオーバー・閉じる操作と、出し入れでトップバーが動かないことを確かめる
const SHOTS = process.env.E2E_SHOT_DIR;

const ENTRIES = [
  {
    id: 'aaaa1111',
    check: 'choice_prompt',
    version: '2.1.340',
    signature: 'input-needed:no-question',
    message: '回答待ち（input needed）の選択肢は読めましたが、質問文が空でした',
    savedPath: '/home/e2e/.claude-bridge/format-drift/aaaa1111.txt',
    sessionLabel: 'e2e tab',
    firstSeenAt: Date.now() - 60_000,
    lastSeenAt: Date.now(),
    count: 3,
  },
  {
    id: 'bbbb2222',
    check: 'unknown_status',
    version: '2.1.340',
    signature: 'waitingFor:plan approval',
    message: 'waitingFor に未知の値 "plan approval" が来ました（既知: input needed / permission prompt / dialog open）',
    savedPath: null,
    sessionLabel: 'e2e tab',
    firstSeenAt: Date.now() - 120_000,
    lastSeenAt: Date.now() - 120_000,
    count: 1,
  },
];

async function setup(page, theme = 'dark') {
  let socket;
  const sent = [];
  await page.addInitScript((t) => {
    localStorage.setItem('showHome', 'true');
    localStorage.setItem('appTheme', t);
  }, theme);
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => sent.push(JSON.parse(raw)));
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: [] }));
  return { send: (msg) => socket.send(JSON.stringify(msg)), sent };
}

const rectOf = (loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, left: r.left, width: r.width, height: r.height };
  });

test.describe('形式のずれの通知', () => {
  test('件数があるときだけアイコンを出し、出し入れでトップバーの要素が動かない', async ({ page }) => {
    const { send, sent } = await setup(page);
    const header = page.locator('.app-header');
    const slot = page.locator('.drift-notice');
    const theme = page.locator('.theme-toggle');
    const share = page.locator('.share-toggle');
    await expect(slot).toHaveCount(1);
    await expect(page.locator('.drift-trigger')).toHaveCount(0);

    const before = {
      header: await rectOf(header),
      slot: await rectOf(slot),
      theme: await rectOf(theme),
      share: await rectOf(share),
    };

    send({ type: 'format_drift', entries: ENTRIES });
    const trigger = page.locator('.drift-trigger');
    await expect(trigger).toBeVisible();
    await expect(trigger.locator('.drift-count')).toHaveText('2');
    await expect(trigger).toHaveAttribute('title', /2 件: 選択肢の画面 \/ 状態ファイルの値/);

    expect(await rectOf(header)).toEqual(before.header);
    expect(await rectOf(slot)).toEqual(before.slot);
    expect(await rectOf(theme)).toEqual(before.theme);
    expect(await rectOf(share)).toEqual(before.share);

    // ポップオーバー: 検知器名・バージョン・回数・保存先
    await trigger.click();
    const popover = page.locator('.drift-popover');
    await expect(popover).toBeVisible();
    const items = popover.locator('.drift-item');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0).locator('.drift-item-label')).toHaveText('選択肢の画面');
    await expect(items.nth(0).locator('.drift-item-meta')).toContainText('v2.1.340 · 3 回');
    await expect(items.nth(0).locator('.drift-path')).toContainText('aaaa1111.txt');
    await expect(items.nth(1).locator('.drift-path')).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/format-drift-dark.png` });

    // ポップオーバーを開いてもトップバーは動かない
    expect(await rectOf(header)).toEqual(before.header);

    // Esc で閉じる・外側クリックで閉じる
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    await trigger.click();
    await expect(popover).toBeVisible();
    await page.mouse.click(10, 300);
    await expect(popover).toHaveCount(0);

    // 個別の閉じる・すべて閉じるはサーバーへ dismiss_format_drift を送る
    await trigger.click();
    await items.nth(1).hover();
    await items.nth(1).locator('.drift-item-dismiss').click();
    await expect
      .poll(() => sent.filter((m) => m.type === 'dismiss_format_drift'))
      .toEqual([{ type: 'dismiss_format_drift', id: 'bbbb2222' }]);
    send({ type: 'format_drift', entries: [ENTRIES[0]] });
    await expect(items).toHaveCount(1);
    await popover.locator('.drift-dismiss-all').click();
    await expect
      .poll(() => sent.filter((m) => m.type === 'dismiss_format_drift').at(-1))
      .toEqual({ type: 'dismiss_format_drift' });

    // 全件消えたらアイコンも消え、枠は残る（周りは動かない）
    send({ type: 'format_drift', entries: [] });
    await expect(trigger).toHaveCount(0);
    await expect(popover).toHaveCount(0);
    expect(await rectOf(slot)).toEqual(before.slot);
    expect(await rectOf(theme)).toEqual(before.theme);
  });

  test('共有モードでは保存先パスとタブ名を出さない', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('bridgeShareMode', '1'));
    const { send } = await setup(page);
    send({ type: 'format_drift', entries: ENTRIES });
    await page.locator('.drift-trigger').click();
    const popover = page.locator('.drift-popover');
    await expect(popover.locator('.drift-item')).toHaveCount(2);
    await expect(popover.locator('.drift-path')).toHaveCount(0);
    await expect(popover.locator('.drift-item-session')).toHaveCount(0);
  });

  test('ライトテーマでも読める', async ({ page }) => {
    const { send } = await setup(page, 'light');
    send({ type: 'format_drift', entries: ENTRIES });
    await page.locator('.drift-trigger').click();
    await expect(page.locator('.drift-popover')).toBeVisible();
    await expect(page.locator('body')).toHaveClass(/light-mode/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/format-drift-light.png` });
  });
});
