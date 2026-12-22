import { test, expect } from '@playwright/test';

// 本文中の session ID のクリックで open_session_by_id を送る。本物の tmux を触らないよう WebSocket を差し替える
const SHOTS = process.env.E2E_SHOT_DIR;
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const tab = (id, claudeSessionId, type = 'readonly') => ({
  id,
  type,
  claudeSessionId,
  projectDir: 'e2e-sid',
  name: id,
  cwd: process.cwd(),
  alive: true,
});
const REPLY = [
  `インラインは \`${B}\`、コマンドは \`claude --resume ${C}\` です。`,
  '',
  `拾わない: https://example.com/${B} と /tmp/${B}/x`,
  '',
  '```',
  B,
  '```',
].join('\n');

test('本文の session ID をクリックするとそのセッションを開く要求を送り、開いたタブへ移る', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('showHome', 'false');
    localStorage.setItem('activeSessionId', 'e2e-sid-a');
  });
  let socket;
  const opens = [];
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'open_session_by_id') opens.push(msg.claudeSessionId);
      if (msg.type === 'load_session_history' && msg.sessionId === 'e2e-sid-a') {
        ws.send(
          JSON.stringify({
            type: 'session_history',
            bridgeSessionId: msg.sessionId,
            messages: [
              { role: 'human', uuid: 'u1', content: `${A} の続き`, timestamp: '2026-11-26T01:00:00Z' },
              { role: 'assistant', uuid: 'a1', content: REPLY, timestamp: '2026-11-26T01:00:05Z' },
            ],
          }),
        );
      }
    });
  });
  await page.goto('/');
  await expect.poll(() => !!socket).toBe(true);
  socket.send(JSON.stringify({ type: 'session_list', sessions: [tab('e2e-sid-a', 'e2e-sid-claude')] }));

  const links = page.locator('.session-id-link');
  await expect(links).toHaveText([A, B, `claude --resume ${C}`]);
  if (SHOTS) {
    await page.screenshot({ path: `${SHOTS}/session-id-dark.png` });
    await page.locator('body').evaluate((b) => b.classList.add('light-mode'));
    await page.screenshot({ path: `${SHOTS}/session-id-light.png` });
    await page.locator('body').evaluate((b) => b.classList.remove('light-mode'));
  }

  // ドラッグで文字を選んだだけでは開かない（ID をコピーできる）
  const box = await links.nth(0).boundingBox();
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  expect(await page.evaluate(() => globalThis.getSelection().toString())).toContain('0000-4000-8000');
  expect(opens).toEqual([]);

  // 選択が残っていても、別の ID のクリックは効く
  await links.nth(1).click();
  await expect.poll(() => opens).toEqual([B]);
  await links.nth(2).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => opens).toEqual([B, C]);
  await links.nth(0).click();
  await expect.poll(() => opens).toEqual([B, C, A]);

  // 失敗は今見ているチャットに出る
  socket.send(JSON.stringify({ type: 'error', message: `セッション ${A} が見つかりません` }));
  await expect(page.locator('.chat-message.system')).toContainText('見つかりません');

  // サーバーが開いたら、そのタブへ移る
  socket.send(
    JSON.stringify({
      type: 'session_list',
      sessions: [tab('e2e-sid-a', 'e2e-sid-claude'), tab('e2e-sid-b', B, 'tmux')],
    }),
  );
  socket.send(JSON.stringify({ type: 'session_opened', bridgeSessionId: 'e2e-sid-b' }));
  await expect(links).toHaveCount(0);
});
