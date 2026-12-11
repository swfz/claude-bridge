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
