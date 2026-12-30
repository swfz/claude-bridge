import { test, expect } from '@playwright/test';

// /branch・/clear への追従（クライアント側）。WebSocket を差し替えて、分岐の 1 行と
// claudeSessionId が A→B に変わったときの Star・センシティブ指定の引き継ぎを確かめる
const OLD = 'aaaaaaaa-0000-4000-8000-000000000001';
const NEW = 'bbbbbbbb-0000-4000-8000-000000000002';
const SESSION = {
  id: 'e2e-branch-tab',
  type: 'tmux',
  claudeSessionId: OLD,
  projectDir: 'e2e-branch',
  name: 'e2e branch',
  cwd: process.cwd(),
  paneId: '%999',
  target: 'e2e:1.1',
  status: 'idle',
  alive: true,
};
const SHOTS = process.env.E2E_SHOT_DIR;

async function setup(page) {
  await page.addInitScript(
    ({ id, old }) => {
      localStorage.setItem('showHome', 'false');
      localStorage.setItem('activeSessionId', id);
      localStorage.setItem('homeStarredSessions', JSON.stringify([old]));
      localStorage.setItem('homeSensitiveSessions', JSON.stringify([old]));
    },
    { id: SESSION.id, old: OLD },
  );
  let socket;
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'load_session_history') {
        ws.send(
          JSON.stringify({
            type: 'session_history',
            bridgeSessionId: msg.sessionId,
            messages: [
              { role: 'human', uuid: 'u1', content: '分岐する前の指示', timestamp: '2026-12-12T01:00:00Z' },
              { role: 'assistant', uuid: 'a1', content: '分岐する前の応答', timestamp: '2026-12-12T01:00:05Z' },
            ],
          }),
        );
      }
    });
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: [SESSION] }));
  await expect(page.locator('.chat-message.assistant').filter({ hasText: '分岐する前の応答' })).toBeVisible();
  return socket;
}

test.describe('/branch への追従', () => {
  test('分岐の 1 行を出し、元の ID をコピーでき、Star・センシティブ指定を分岐先にも付ける', async ({ page }) => {
    const socket = await setup(page);
    // サーバーが監視を付け替えると、session_list の claudeSessionId が新しい ID になり、分岐の印が届く
    socket.send(JSON.stringify({ type: 'session_list', sessions: [{ ...SESSION, claudeSessionId: NEW }] }));
    socket.send(
      JSON.stringify({
        type: 'chat_message',
        bridgeSessionId: SESSION.id,
        role: 'branch',
        content: '',
        fromSessionId: OLD,
        uuid: 'u-branch',
        timestamp: '2026-12-12T01:01:00Z',
      }),
    );
    socket.send(
      JSON.stringify({
        type: 'chat_message',
        bridgeSessionId: SESSION.id,
        role: 'assistant',
        content: '分岐した後の応答',
        uuid: 'a2',
        timestamp: '2026-12-12T01:01:05Z',
      }),
    );

    const branch = page.locator('.chat-message.branch');
    await expect(branch).toHaveCount(1);
    await expect(branch).toContainText('分岐');
    await expect(branch).toContainText('元のセッション');
    await expect(branch.locator('.session-id-copy')).toHaveText(OLD.slice(0, 8));
    await expect(branch).toHaveAttribute('title', new RegExp(`claude -r ${OLD}`));
    await expect(page.locator('.chat-message.assistant').filter({ hasText: '分岐した後の応答' })).toBeVisible();

    // Star とセンシティブ指定は分岐先にも付き、元にも残る
    const read = (key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]'), key);
    await expect.poll(() => read('homeStarredSessions')).toEqual([OLD, NEW]);
    await expect.poll(() => read('homeSensitiveSessions')).toEqual([OLD, NEW]);

    if (SHOTS) {
      await branch.screenshot({ path: `${SHOTS}/branch-dark.png` });
      await page.evaluate(() => globalThis.document.body.classList.add('light-mode'));
      await branch.screenshot({ path: `${SHOTS}/branch-light.png` });
    }
  });
});

// 分岐先のタブを分岐元のタブの直下に一段字下げして並べる（サイドバー）
const CHILD = 'cccccccc-0000-4000-8000-000000000003';
const OTHER = 'dddddddd-0000-4000-8000-000000000004';
const parentTab = {
  id: 'e2e-fork-parent',
  type: 'readonly',
  claudeSessionId: OLD,
  projectDir: 'e2e-branch',
  name: 'fork parent',
  cwd: process.cwd(),
  alive: true,
};
const childTab = {
  ...SESSION,
  id: 'e2e-fork-child',
  claudeSessionId: NEW,
  name: 'fork child',
  forkedFromSessionId: OLD,
};
const grandTab = {
  ...parentTab,
  id: 'e2e-fork-grand',
  claudeSessionId: CHILD,
  name: 'fork grand',
  forkedFromSessionId: NEW,
};
const otherTab = { ...parentTab, id: 'e2e-fork-other', claudeSessionId: OTHER, name: 'fork other' };

async function setupTabs(page, sessions, init = {}) {
  await page.addInitScript(
    ({ starred, groups }) => {
      localStorage.setItem('showHome', 'true');
      localStorage.setItem('sidebarCollapsed', '0');
      if (starred) localStorage.setItem('homeStarredSessions', JSON.stringify(starred));
      if (groups) localStorage.setItem('sidebarTabGroups', JSON.stringify(groups));
    },
    { starred: init.starred || null, groups: init.groups || null },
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
  socket.send(JSON.stringify({ type: 'session_list', sessions }));
  await expect(page.locator('.tabs-list .tab')).toHaveCount(sessions.length);
  return socket;
}

const tabNames = (page) => page.locator('.tabs-list .tab .tab-name').allTextContents();
const tabRects = (page) =>
  page.locator('.tabs-list .tab').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { name: el.querySelector('.tab-name')?.textContent, top: r.top, height: r.height, left: r.left };
    }),
  );

test.describe('分岐先の入れ子', () => {
  test('分岐元の直下に一段字下げで出し、深さは 2 段まで。字下げの出し入れで行の位置は変わらない', async ({ page }) => {
    // サーバーの順は 親・子・孫・他 なので、入れ子の有無で並びは同じ（字下げだけが変わる）
    const plain = [parentTab, childTab, grandTab, otherTab].map(({ forkedFromSessionId: _f, ...s }) => s);
    const socket = await setupTabs(page, plain);
    const before = await tabRects(page);
    await expect(page.locator('.tabs-list .tab.tab-fork')).toHaveCount(0);

    socket.send(JSON.stringify({ type: 'session_list', sessions: [parentTab, childTab, grandTab, otherTab] }));
    await expect(page.locator('.tabs-list .tab.tab-fork-1')).toHaveCount(1);
    await expect(page.locator('.tabs-list .tab.tab-fork-2')).toHaveCount(1);
    expect(await tabNames(page)).toEqual(['fork parent', 'fork child', 'fork grand', 'fork other']);
    const after = await tabRects(page);
    for (let i = 0; i < before.length; i++) {
      expect(after[i].top).toBe(before[i].top);
      expect(after[i].height).toBe(before[i].height);
    }
    // 字下げは子が 1 段、孫が 2 段
    expect(after[1].left - after[0].left).toBe(14);
    expect(after[2].left - after[0].left).toBe(28);
    expect(after[3].left).toBe(after[0].left);
    await page.locator('.tabs-list .tab.tab-fork-1').hover();
    await expect(page.locator('.tab-card')).toContainText('fork parent（/branch）');
    await page.mouse.move(900, 500);
    await expect(page.locator('.tab-card')).toHaveCount(0);

    if (SHOTS) {
      const list = page.locator('.tabs-list');
      await list.screenshot({ path: `${SHOTS}/fork-nest-dark.png` });
      await page.evaluate(() => globalThis.document.body.classList.add('light-mode'));
      await list.screenshot({ path: `${SHOTS}/fork-nest-light.png` });
    }
  });

  test('サーバーの順に関わらず分岐元の直後に並べ、Alt+数字 もその順に従う', async ({ page }) => {
    await setupTabs(page, [parentTab, otherTab, childTab]);
    expect(await tabNames(page)).toEqual(['fork parent', 'fork child', 'fork other']);
    await page.keyboard.press('Alt+2');
    await expect(page.locator('.tabs-list .tab.active .tab-name')).toHaveText('fork child');
    await page.keyboard.press('Alt+3');
    await expect(page.locator('.tabs-list .tab.active .tab-name')).toHaveText('fork other');
  });

  test('分岐元のタブを閉じると子は普通のタブに、孫は一段繰り上がる', async ({ page }) => {
    const socket = await setupTabs(page, [parentTab, childTab, grandTab, otherTab]);
    await expect(page.locator('.tabs-list .tab.tab-fork-2')).toHaveCount(1);
    socket.send(JSON.stringify({ type: 'session_list', sessions: [childTab, grandTab, otherTab] }));
    await expect(page.locator('.tabs-list .tab')).toHaveCount(3);
    expect(await tabNames(page)).toEqual(['fork child', 'fork grand', 'fork other']);
    await expect(page.locator('.tabs-list .tab.tab-fork-2')).toHaveCount(0);
    await expect(page.locator('.tabs-list .tab.tab-fork-1 .tab-name')).toHaveText('fork grand');
  });

  test('ブラウザを閉じていた間の分岐でも分岐元の Star を一度だけ引き継ぐ', async ({ page }) => {
    const socket = await setupTabs(page, [parentTab, childTab], { starred: [OLD] });
    const read = () => page.evaluate(() => JSON.parse(localStorage.getItem('homeStarredSessions') || '[]'));
    await expect.poll(read).toEqual([OLD, NEW]);
    // 人が子から外したら、次の session_list で付け直さない
    await page.evaluate((id) => {
      const list = JSON.parse(localStorage.getItem('sidebarForkInherited') || '[]');
      if (!list.includes(id)) throw new Error('引き継ぎ済みに入っていない');
    }, NEW);
    await page.locator('.tabs-list .tab').filter({ hasText: 'fork child' }).hover();
    await page.locator('.tabs-list .tab').filter({ hasText: 'fork child' }).locator('.tab-toggle-star').click();
    await expect.poll(read).toEqual([OLD]);
    socket.send(JSON.stringify({ type: 'session_list', sessions: [parentTab, { ...childTab, status: 'busy' }] }));
    await page.waitForTimeout(300);
    expect(await read()).toEqual([OLD]);
  });

  test('分岐元が手動グループにいたら、付け替えた分岐先も同じグループに入れて入れ子にする', async ({ page }) => {
    const groups = { groups: [{ id: 'm', name: '手動' }], assign: { [OLD]: 'g:m' }, collapsed: [], colors: {} };
    const tmuxOld = { ...SESSION, name: 'fork child' };
    const socket = await setupTabs(page, [tmuxOld, otherTab], { groups });
    await expect(page.locator('.tab-group.manual .tab .tab-name')).toHaveText(['fork child']);
    // サーバーが監視を B へ付け替え、分岐元 A を閲覧タブで開き直した
    socket.send(
      JSON.stringify({
        type: 'session_list',
        sessions: [{ ...tmuxOld, claudeSessionId: NEW, forkedFromSessionId: OLD }, otherTab, parentTab],
      }),
    );
    await expect(page.locator('.tab-group.manual .tab .tab-name')).toHaveText(['fork parent', 'fork child']);
    await expect(page.locator('.tab-group.manual .tab.tab-fork-1 .tab-name')).toHaveText('fork child');
    const assign = await page.evaluate(() => JSON.parse(localStorage.getItem('sidebarTabGroups')).assign);
    expect(assign).toEqual({ [OLD]: 'g:m', [NEW]: 'g:m' });
  });
});
