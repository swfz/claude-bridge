import { test, expect } from '@playwright/test';

// サイドバーの Fork（親子関係を持たせた新規セッション）。WebSocket を差し替えて、
// 名前の規則で親を示した子（サーバーが childOfSessionId を付け、名前から `<親8>/` を剥がして配る）が
// 親の直下に入れ子で出ること、Fork ボタンが tmux タブにだけ出ること、入力欄の出し入れで行が動かないこと、
// Enter で spawn_child_session が送られることを確かめる。実際の起動（tmux）はしない
const PARENT = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHILD = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';
const VIEW = 'dddddddd-0000-4000-8000-000000000004';
const cwd = process.cwd();
const SESSIONS = [
  {
    id: 'e2e-parent',
    type: 'tmux',
    claudeSessionId: PARENT,
    projectDir: 'e2e-child',
    name: 'e2e 親のセッション',
    cwd,
    paneId: '%901',
    target: 'e2e:1.1',
    status: 'idle',
    alive: true,
  },
  {
    id: 'e2e-other',
    type: 'tmux',
    claudeSessionId: OTHER,
    projectDir: 'e2e-child',
    name: 'e2e 別のセッション',
    cwd,
    paneId: '%902',
    target: 'e2e:1.2',
    status: 'idle',
    alive: true,
  },
  {
    id: 'e2e-view',
    type: 'readonly',
    claudeSessionId: VIEW,
    projectDir: 'e2e-child',
    name: 'e2e 閲覧のセッション',
    cwd,
    alive: true,
  },
  { id: 'e2e-pty', name: 'e2e 内蔵のセッション', cwd, status: 'idle', alive: true },
  // サーバーが名前（aaaaaaaa/子のタイトル）から剥がした表示名と、解決した親の ID
  {
    id: 'e2e-child',
    type: 'tmux',
    claudeSessionId: CHILD,
    childOfSessionId: PARENT,
    projectDir: 'e2e-child',
    name: '子のタイトル',
    userNamed: true,
    cwd,
    paneId: '%903',
    target: 'e2e:1.3',
    status: 'idle',
    alive: true,
  },
];
const SHOTS = process.env.E2E_SHOT_DIR;

async function setup(page, { marked = false } = {}) {
  await page.addInitScript(
    ({ id, parent, marked }) => {
      localStorage.setItem('showHome', 'false');
      localStorage.setItem('activeSessionId', id);
      if (marked) {
        // 親に Star・センシティブ指定を付け、手動グループに入れておく
        localStorage.setItem('homeStarredSessions', JSON.stringify([parent]));
        localStorage.setItem('homeSensitiveSessions', JSON.stringify([parent]));
        localStorage.setItem(
          'sidebarTabGroups',
          JSON.stringify({
            groups: [{ id: 'm', name: '手動' }],
            assign: { [parent]: 'g:m' },
            collapsed: [],
            colors: {},
          }),
        );
      }
    },
    { id: 'e2e-other', parent: PARENT, marked },
  );
  let socket;
  const sent = [];
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      sent.push(msg);
      if (msg.type === 'load_session_history') {
        ws.send(JSON.stringify({ type: 'session_history', bridgeSessionId: msg.sessionId, messages: [] }));
      }
    });
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: SESSIONS }));
  await expect(page.locator('.tab-name', { hasText: '子のタイトル' })).toBeVisible();
  return { socket, sent };
}

const tabOf = (page, name) => page.locator('.tab').filter({ has: page.locator('.tab-name', { hasText: name }) });

// 全タブの位置と高さ（入力欄・ボタンの出し入れで変わらないことを見る）
const tabRects = (page) =>
  page.locator('.tab').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, height: r.height, left: r.left };
    }),
  );

test.describe('サイドバーの Fork（子セッション）', () => {
  test('名前規則の子は親の直下に入れ子で出て、ID は表示しない', async ({ page }) => {
    await setup(page);
    const names = await page.locator('.tab .tab-name').allTextContents();
    const parentIdx = names.indexOf('e2e 親のセッション');
    expect(names[parentIdx + 1]).toBe('子のタイトル');
    const child = tabOf(page, '子のタイトル');
    await expect(child).toHaveClass(/tab-fork-1/);
    // 子のタイトルに親の ID（先頭 8 文字）を出さない
    await expect(child).not.toContainText('aaaaaaaa');
    // 親はタブ名の title で示す（/branch の分岐先とは文言を分ける）
    const title = await child.locator('.tab-name').getAttribute('title');
    expect(title).toContain('Fork の子セッション（親: e2e 親のセッション');
    // Star・センシティブは引き継がない（付いていない）
    await expect(child.locator('.tab-mark-star')).toHaveCount(0);
    await expect(child.locator('.tab-mark-lock')).toHaveCount(0);
  });

  test('親の Star・センシティブ指定は子に引き継がず、手動グループの割り当てだけ引き継いで入れ子にする', async ({
    page,
  }) => {
    await setup(page, { marked: true });
    const parent = tabOf(page, 'e2e 親のセッション');
    const child = tabOf(page, '子のタイトル');
    await expect(parent.locator('.tab-mark-star')).toHaveCount(1);
    await expect(parent.locator('.tab-mark-lock')).toHaveCount(1);
    // 子も親と同じ手動グループに入り、親の直下に入れ子で出る
    const manual = page.locator('.tab-group.manual');
    await expect(manual.locator('.tab .tab-name')).toHaveText(['e2e 親のセッション', '子のタイトル']);
    await expect(child).toHaveClass(/tab-fork-1/);
    await expect(child.locator('.tab-mark-star')).toHaveCount(0);
    await expect(child.locator('.tab-mark-lock')).toHaveCount(0);
    const read = (key) => page.evaluate((k) => JSON.parse(globalThis.localStorage.getItem(k) || 'null'), key);
    await expect.poll(async () => (await read('sidebarTabGroups')).assign).toEqual({ [PARENT]: 'g:m', [CHILD]: 'g:m' });
    expect(await read('homeStarredSessions')).toEqual([PARENT]);
    expect(await read('homeSensitiveSessions')).toEqual([PARENT]);
  });

  test('Fork ボタンは tmux タブにだけ出る', async ({ page }) => {
    await setup(page);
    await expect(tabOf(page, 'e2e 親のセッション').locator('.tab-spawn-child')).toHaveCount(1);
    await expect(tabOf(page, 'e2e 別のセッション').locator('.tab-spawn-child')).toHaveCount(1);
    await expect(tabOf(page, 'e2e 閲覧のセッション').locator('.tab-spawn-child')).toHaveCount(0);
    await expect(tabOf(page, 'e2e 内蔵のセッション').locator('.tab-spawn-child')).toHaveCount(0);
  });

  test('ボタン・入力欄の出し入れで行が動かず、Enter で起動を送り、Esc で取り消す', async ({ page }) => {
    const { sent } = await setup(page);
    const parent = tabOf(page, 'e2e 親のセッション');
    // マウスを外に置いた状態（ボタンが出ていない）
    await page.mouse.move(900, 500);
    const before = await tabRects(page);

    await parent.hover();
    const button = parent.locator('.tab-spawn-child');
    await expect(button).toBeVisible();
    expect(await tabRects(page)).toEqual(before);

    await button.click();
    const input = parent.locator('.tab-child-input');
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    expect(await tabRects(page)).toEqual(before);
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/child-session-input.png` });
      await page.evaluate(() => globalThis.document.body.classList.add('light-mode'));
      await page.screenshot({ path: `${SHOTS}/child-session-input-light.png` });
      await page.evaluate(() => globalThis.document.body.classList.remove('light-mode'));
    }

    // Esc で取り消す（何も送らない）
    await input.press('Escape');
    await expect(input).toHaveCount(0);
    expect(sent.some((m) => m.type === 'spawn_child_session')).toBe(false);
    await page.mouse.move(900, 500);
    expect(await tabRects(page)).toEqual(before);

    // もう一度開いて Enter で起こす。アクティブタブは変えない
    await parent.hover();
    await button.click();
    await input.fill('ログの整理');
    await input.press('Enter');
    await expect(input).toHaveCount(0);
    await expect
      .poll(() => sent.find((m) => m.type === 'spawn_child_session'))
      .toEqual({ type: 'spawn_child_session', sessionId: 'e2e-parent', title: 'ログの整理' });
    await expect(tabOf(page, 'e2e 別のセッション')).toHaveClass(/active/);
    await page.mouse.move(900, 500);
    expect(await tabRects(page)).toEqual(before);
  });

  test('空のまま Enter では送らない', async ({ page }) => {
    const { sent } = await setup(page);
    const parent = tabOf(page, 'e2e 親のセッション');
    await parent.hover();
    await parent.locator('.tab-spawn-child').click();
    const input = parent.locator('.tab-child-input');
    await input.fill('   ');
    await input.press('Enter');
    await expect(input).toBeVisible();
    expect(sent.some((m) => m.type === 'spawn_child_session')).toBe(false);
  });
});
