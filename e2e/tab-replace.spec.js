import { test, expect } from '@playwright/test';

// 閲覧タブを同じ claudeSessionId の tmux タブに置き換える（サーバーの session_list の replacedTabs）。
// WebSocket を差し替えて、置き換えの前後でサイドバーの同じ位置に出ること・入れ子が保たれること・
// 他の行が動かないこと・アクティブの移り方を確かめる
const A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const C = 'cccccccc-0000-4000-8000-0000000000c3';
const D = 'dddddddd-0000-4000-8000-0000000000d4';
const SHOTS = process.env.E2E_SHOT_DIR;
const cwd = process.cwd();

const tmuxTab = (id, claudeSessionId, name, extra = {}) => ({
  id,
  type: 'tmux',
  claudeSessionId,
  projectDir: 'e2e-replace',
  name,
  cwd,
  paneId: '%990',
  target: 'e2e:1.1',
  status: 'idle',
  alive: true,
  ...extra,
});
const readonlyTab = (id, claudeSessionId, name) => ({
  id,
  type: 'readonly',
  claudeSessionId,
  projectDir: 'e2e-replace',
  name,
  cwd,
  alive: true,
});

const other = tmuxTab('e2e-rp-other', C, 'other');
// 分岐先 B（分岐元 A の閲覧タブの直下に入れ子）
const child = tmuxTab('e2e-rp-child', B, 'child', { forkedFromSessionId: A, paneId: '%991' });
const later = readonlyTab('e2e-rp-later', D, 'later');
const parentRo = readonlyTab('e2e-rp-parent-ro', A, 'parent');
const parentTmux = tmuxTab('e2e-rp-parent-tmux', A, 'parent', { paneId: '%992', status: 'starting' });
// サーバーの順は tmux タブが先・閲覧タブは開いた順。分岐元の閲覧タブは最後に開いた
const before = [other, child, later, parentRo];
const after = [other, child, parentTmux, later];

async function setup(page, { active, order } = {}) {
  await page.addInitScript(
    ({ activeId, savedOrder }) => {
      localStorage.setItem('showHome', 'false');
      localStorage.setItem('sidebarCollapsed', '0');
      localStorage.setItem('activeSessionId', activeId);
      if (savedOrder) localStorage.setItem('sidebarTabOrder', JSON.stringify(savedOrder));
    },
    { activeId: active, savedOrder: order || null },
  );
  let socket;
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'load_session_history') {
        ws.send(JSON.stringify({ type: 'session_history', bridgeSessionId: msg.sessionId, messages: [] }));
      }
    });
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: before }));
  await expect(page.locator('.tabs-list .tab')).toHaveCount(before.length);
  return socket;
}

const tabRects = (page) =>
  page.locator('.tabs-list .tab').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return {
        name: el.querySelector('.tab-name')?.textContent,
        top: r.top,
        height: r.height,
        left: r.left,
        fork: el.classList.contains('tab-fork-1'),
      };
    }),
  );

test.describe('閲覧タブを tmux タブに置き換える', () => {
  for (const { label, order } of [
    { label: '並びを保存していない', order: null },
    { label: '並びに分岐元のキーがある', order: [C, D, A, B] },
  ]) {
    test(`${label}ときも同じ位置に出て、分岐先の入れ子と他の行の位置が変わらない`, async ({ page }) => {
      const socket = await setup(page, { active: other.id, order });
      const rectsBefore = await tabRects(page);
      expect(rectsBefore.map((r) => r.name)).toEqual(['other', 'later', 'parent', 'child']);
      expect(rectsBefore[3].fork).toBe(true);

      if (SHOTS && !order) {
        await page.locator('.tabs-list').screenshot({ path: `${SHOTS}/replace-before-dark.png` });
      }

      socket.send(
        JSON.stringify({
          type: 'session_list',
          sessions: after,
          replacedTabs: [{ from: parentRo.id, to: parentTmux.id }],
        }),
      );
      // 閲覧の印（TbEye）が消えて tmux タブになる
      const parentRow = page.locator('.tabs-list .tab').filter({ hasText: 'parent' });
      await expect(parentRow.locator('.tab-type')).toHaveCount(0);
      const rectsAfter = await tabRects(page);
      expect(rectsAfter.map((r) => r.name)).toEqual(['other', 'later', 'parent', 'child']);
      expect(rectsAfter[3].fork).toBe(true);
      for (let i = 0; i < rectsBefore.length; i++) {
        expect(rectsAfter[i].top).toBe(rectsBefore[i].top);
        expect(rectsAfter[i].height).toBe(rectsBefore[i].height);
        expect(rectsAfter[i].left).toBe(rectsBefore[i].left);
      }
      // 見ていなかったのでアクティブは変わらない
      await expect(page.locator('.tabs-list .tab.active .tab-name')).toHaveText('other');

      if (SHOTS && !order) {
        const list = page.locator('.tabs-list');
        await list.screenshot({ path: `${SHOTS}/replace-after-dark.png` });
        await page.evaluate(() => globalThis.document.body.classList.add('light-mode'));
        await list.screenshot({ path: `${SHOTS}/replace-after-light.png` });
      }
    });
  }

  test('見ていた閲覧タブが置き換えられたら tmux タブがアクティブになる', async ({ page }) => {
    const socket = await setup(page, { active: parentRo.id });
    await expect(page.locator('.tabs-list .tab.active .tab-name')).toHaveText('parent');
    socket.send(
      JSON.stringify({
        type: 'session_list',
        sessions: after,
        replacedTabs: [{ from: parentRo.id, to: parentTmux.id }],
      }),
    );
    await expect.poll(() => page.evaluate(() => localStorage.getItem('activeSessionId'))).toBe(parentTmux.id);
    await expect(page.locator('.tabs-list .tab.active .tab-name')).toHaveText('parent');
  });

  test('閲覧タブで書きかけた本文が、置き換え後の tmux タブの入力欄に残る', async ({ page }) => {
    const socket = await setup(page, { active: parentRo.id });
    const input = page.locator('.input-textarea');
    await input.fill('閲覧タブで書きかけた指示');
    socket.send(
      JSON.stringify({
        type: 'session_list',
        sessions: after,
        replacedTabs: [{ from: parentRo.id, to: parentTmux.id }],
      }),
    );
    await expect.poll(() => page.evaluate(() => localStorage.getItem('activeSessionId'))).toBe(parentTmux.id);
    await expect(page.locator('.input-textarea')).toHaveValue('閲覧タブで書きかけた指示');
  });
});
