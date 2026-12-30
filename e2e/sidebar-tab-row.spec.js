import { test, expect } from '@playwright/test';

// サイドバーのタブは 1 行。使用率の輪が後から届いても行・タイトルの幅が動かないこと、
// 詳細（モデル・使用率の数値・パス）がホバーのカードに出て行を動かさないことを確かめる
const SHOTS = process.env.E2E_SHOT_DIR;
const base = { type: 'tmux', projectDir: 'e2e-row', status: 'idle', alive: true };
const SESSIONS = [
  {
    ...base,
    id: 'r1',
    claudeSessionId: 'aaaaaaaa-0000-4000-8000-000000000001',
    name: '長いタイトルのセッションでサイドバーに収まりきらないもの',
    cwd: '/home/e2e/gh/app',
    paneId: '%901',
  },
  {
    ...base,
    id: 'r2',
    claudeSessionId: 'bbbbbbbb-0000-4000-8000-000000000002',
    name: 'worktree で長いタイトルを持っているセッション',
    cwd: '/home/e2e/gh/app/.claude/worktrees/ancient-forging-church',
    paneId: '%902',
  },
  {
    ...base,
    id: 'r3',
    claudeSessionId: 'cccccccc-0000-4000-8000-000000000003',
    name: '手動グループのタブ',
    cwd: '/home/e2e/gh/other',
    paneId: '%903',
  },
  {
    ...base,
    id: 'r4',
    type: 'readonly',
    claudeSessionId: 'dddddddd-0000-4000-8000-000000000004',
    name: '分岐先の閲覧タブ',
    cwd: '/home/e2e/gh/app/.claude/worktrees/ancient-forging-church',
    forkedFromSessionId: 'bbbbbbbb-0000-4000-8000-000000000002',
  },
];
const PCT = { r1: 20, r2: 45, r3: 70, r4: 100 };

const historyOf = (id) => ({
  type: 'session_history',
  bridgeSessionId: id,
  messages: [
    {
      id: `m-${id}`,
      role: 'assistant',
      content: 'ok',
      timestamp: '2026-01-01T00:00:00Z',
      contextUsage: { contextTokens: PCT[id] * 2000, contextWindow: 200000, model: 'claude-opus-5-5' },
    },
  ],
});

async function setup(page, width = 240) {
  await page.addInitScript((w) => {
    localStorage.setItem('showHome', 'true');
    localStorage.setItem('sidebarWidth', String(w));
    localStorage.setItem(
      'sidebarTabGroups',
      JSON.stringify({
        groups: [{ id: 'm', name: '手動' }],
        assign: { 'cccccccc-0000-4000-8000-000000000003': 'g:m' },
        collapsed: [],
        colors: {},
      }),
    );
  }, width);
  let socket;
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: SESSIONS }));
  await expect(page.locator('.tabs-list .tab')).toHaveCount(4);
  return socket;
}

const rects = (page) =>
  page.locator('.tabs-list .tab').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const n = el.querySelector('.tab-name').getBoundingClientRect();
      return { top: r.top, height: r.height, nameLeft: n.left, nameWidth: n.width };
    }),
  );
const tab = (page, name) => page.locator('.tabs-list .tab').filter({ hasText: name });

for (const width of [240, 160]) {
  test(`使用率が届いてもホバーしても行とタイトルが動かない（幅 ${width}）`, async ({ page }) => {
    const socket = await setup(page, width);
    await page.mouse.move(900, 600);
    const before = await rects(page);
    for (const r of before) {
      expect(r.height).toBeLessThan(28);
      expect(r.nameWidth).toBeGreaterThan(20);
    }
    await expect(page.locator('.tab-context-fill')).toHaveCount(0);
    for (const s of SESSIONS) socket.send(JSON.stringify(historyOf(s.id)));
    await expect(page.locator('.tab-context-fill')).toHaveCount(4);
    expect(await rects(page)).toEqual(before);

    await tab(page, 'worktree で').hover();
    const card = page.locator('.tab-card');
    await expect(card).toContainText('claude-opus-5-5');
    await expect(card).toContainText('45%（90.0k / 200.0k）');
    await expect(card).toContainText('/home/e2e/gh/app/.claude/worktrees/ancient-forging-church');
    expect(await rects(page)).toEqual(before);
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/row-${width}-dark.png` });
      await page.evaluate(() => globalThis.document.body.classList.add('light-mode'));
      await page.screenshot({ path: `${SHOTS}/row-${width}-light.png` });
    }
    await page.mouse.move(900, 600);
    await expect(card).toHaveCount(0);
  });
}

test('ディレクトリ名は見出しと違えばプロジェクト名、同じなら worktree 名を出す', async ({ page }) => {
  await setup(page);
  await expect(tab(page, '長いタイトルのセッション').locator('.tab-dir')).toHaveCount(0);
  await expect(tab(page, 'worktree で').locator('.tab-dir')).toHaveText('ancient-forging-church');
  await expect(tab(page, '手動グループのタブ').locator('.tab-dir')).toHaveText('other');
});

test('カードを出した行が共有モードで消えたら、解除してもカードはひとりでに出ない', async ({ page }) => {
  await page.addInitScript(
    (id) => localStorage.setItem('homeSensitiveSessions', JSON.stringify([id])),
    SESSIONS[0].claudeSessionId,
  );
  await setup(page);
  const card = page.locator('.tab-card');
  await tab(page, '長いタイトルのセッション').hover();
  await expect(card).toBeVisible();
  await page.keyboard.press('Alt+Shift+S');
  await expect(page.locator('.tabs-list .tab')).toHaveCount(3);
  await expect(card).toHaveCount(0);
  await page.mouse.move(900, 600);
  await page.keyboard.press('Alt+Shift+S');
  await expect(page.locator('.tabs-list .tab')).toHaveCount(4);
  await page.waitForTimeout(500);
  await expect(card).toHaveCount(0);
});

test('カードは押すと閉じ、画面の下端からはみ出さず、キーボードのフォーカスでも出る', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 420 });
  await setup(page);
  const card = page.locator('.tab-card');
  const last = tab(page, '分岐先の閲覧');
  await last.scrollIntoViewIfNeeded();
  await last.hover();
  await expect(card).toBeVisible();
  const box = await card.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(420);
  await last.locator('.tab-name').click({ position: { x: 5, y: 5 } });
  await expect(card).toHaveCount(0);

  await page.mouse.move(900, 200);
  await page.locator('.tab-new').focus();
  // 行のボタンは display: none だとフォーカスを受けないので、ホバーで出してからキーで移る
  await last.hover();
  await last.locator('.tab-toggle-star').focus();
  await page.keyboard.press('Tab');
  await expect(card).toBeVisible();
});
