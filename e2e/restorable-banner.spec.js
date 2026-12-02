import { test, expect } from '@playwright/test';

// ホームの「再開待ち」バナー（RestorableBanner）。再開待ちは再起動時の tmux の読み取りで決まり
// fixture サーバーでは作れないので、working-indicator.spec.js と同じく WebSocket を差し替えて
// restorable_tabs を手で配る。再開・破棄はボタンが送る WS メッセージだけを確かめる（tmux は触らない）
const SHOTS = process.env.E2E_SHOT_DIR;

const TABS = [
  {
    claudeSessionId: 'e2e-restorable-1',
    name: 'ホーム画面の再開バナーを直す',
    cwd: '/home/e2e/gh/claude-bridge',
    tmuxSession: 'main',
    windowName: 'bridge',
    wasTab: true,
  },
  {
    claudeSessionId: 'e2e-restorable-2',
    name: null,
    cwd: '/home/e2e/gh/very-long-project-name-for-ellipsis-check',
    tmuxSession: 'work',
    windowName: 'review-window-with-a-rather-long-name',
    wasTab: false,
  },
  {
    claudeSessionId: 'e2e-restorable-3',
    name: '名前がとても長いセッションのタイトルで列からはみ出すかどうかを確かめるためのもの',
    cwd: null,
    tmuxSession: null,
    windowName: null,
    wasTab: false,
  },
];

async function openHomeWithBanner(page, { theme = 'dark' } = {}) {
  await page.addInitScript((t) => {
    localStorage.setItem('showHome', 'true');
    localStorage.setItem('appTheme', t);
  }, theme);
  let socket;
  const sent = [];
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => sent.push(JSON.parse(raw)));
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: [] }));
  socket.send(JSON.stringify({ type: 'restorable_tabs', tabs: TABS, resuming: false }));
  const banner = page.getByTestId('restorable-banner');
  await expect(banner).toBeVisible();
  return { banner, sent, socket };
}

const rectOf = (locator) =>
  locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, left: r.left, height: r.height, width: r.width };
  });

test.describe('再開待ちバナー', () => {
  test('一覧の行は同じ列に揃い、再開と破棄はアイコンと見た目で区別できる', async ({ page }) => {
    const { banner, sent } = await openHomeWithBanner(page);

    // 一覧の開閉で右のボタンが動かない（文言を変えない）
    const resumeAll = banner.getByRole('button', { name: 'まとめて tmux で再開' });
    const before = await rectOf(resumeAll);
    await banner.locator('.restorable-toggle').click();
    await expect(banner.locator('.restorable-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(await rectOf(resumeAll)).toEqual(before);

    const rows = banner.locator('.restorable-item');
    await expect(rows).toHaveCount(TABS.length);

    // 列が揃っている: 各行のメタ・操作の左端が同じ
    const metaLefts = await banner
      .locator('.restorable-meta')
      .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)));
    expect(new Set(metaLefts).size).toBe(1);
    const actionLefts = await banner
      .locator('.restorable-actions')
      .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)));
    expect(new Set(actionLefts).size).toBe(1);

    // 行は罫線で区切る（最後の行以外に下線）
    const borders = await rows.evaluateAll((els) => els.map((el) => globalThis.getComputedStyle(el).borderBottomWidth));
    expect(borders.slice(0, -1).every((w) => w === '1px')).toBe(true);

    // 再開と破棄は見た目が違う（再開は枠あり・本文色、破棄は枠なし）。どちらもアイコン付き
    const first = rows.first();
    const resume = first.getByRole('button', { name: /を再開$/ });
    const dismiss = first.getByRole('button', { name: /を破棄$/ });
    await expect(resume.locator('svg')).toHaveCount(1);
    await expect(dismiss.locator('svg')).toHaveCount(1);
    const styleOf = (l) =>
      l.evaluate((el) => {
        const s = globalThis.getComputedStyle(el);
        return { border: s.borderTopColor, color: s.color };
      });
    expect(await styleOf(resume)).not.toEqual(await styleOf(dismiss));

    if (SHOTS) await page.screenshot({ path: `${SHOTS}/restorable-banner-dark.png` });

    // hover で行・ボタンの位置と高さが変わらない
    const rowBefore = await rectOf(first);
    const secondBefore = await rectOf(rows.nth(1));
    const dismissBefore = await rectOf(dismiss);
    await dismiss.hover();
    expect(await rectOf(first)).toEqual(rowBefore);
    expect(await rectOf(rows.nth(1))).toEqual(secondBefore);
    expect(await rectOf(dismiss)).toEqual(dismissBefore);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/restorable-banner-dark-hover.png` });

    // 押したボタンの行の ID だけが送られる
    await dismiss.click();
    await resume.click();
    expect(sent.filter((m) => m.type === 'dismiss_restorable_tabs').at(-1)).toEqual({
      type: 'dismiss_restorable_tabs',
      claudeSessionIds: ['e2e-restorable-1'],
    });
    expect(sent.filter((m) => m.type === 'resume_restorable_tabs').at(-1)).toEqual({
      type: 'resume_restorable_tabs',
      claudeSessionIds: ['e2e-restorable-1'],
    });
  });

  test('ライトテーマでも同じ並びで描ける', async ({ page }) => {
    const { banner } = await openHomeWithBanner(page, { theme: 'light' });
    await expect(page.locator('body')).toHaveClass(/light-mode/);
    await banner.locator('.restorable-toggle').click();
    await expect(banner.locator('.restorable-item')).toHaveCount(TABS.length);
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/restorable-banner-light.png` });
      await banner.locator('.restorable-item').first().hover();
      await page.screenshot({ path: `${SHOTS}/restorable-banner-light-hover.png` });
    }
  });
});
