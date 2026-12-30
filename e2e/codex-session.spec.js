import { test, expect } from '@playwright/test';

const TITLE = 'E2E Codex: 設定の読み込み修正';

test('Codex の会話が直近の一覧に出て、閲覧タブで読める（送信・再開の操作は出ない）', async ({ page }) => {
  await page.goto('/');

  const row = page.locator('.home-row', { hasText: TITLE });
  await expect(row).toBeVisible();
  await expect(row.getByRole('img', { name: 'Codex' })).toBeVisible();
  const claudeRow = page.locator('.home-row', { hasText: 'ビルド時間を短縮したい' });
  await expect(claudeRow.getByRole('img', { name: 'Claude' })).toBeVisible();
  await expect(row.locator('.home-card-path')).toContainText('codex-project');
  await expect(row.locator('.home-completion')).toHaveCount(0);
  // 承認の自動レビュー（guardian）は人の会話ではないので出さない
  await expect(page.locator('.home-row', { hasText: '承認の自動レビュー' })).toHaveCount(0);

  await row.hover();
  // 途中で失敗した回のタブが復元されていると「タブへ移動」になる
  await expect(row.getByRole('button', { name: /^(閲覧|タブへ移動)$/ })).toBeVisible();
  await expect(row.getByRole('button', { name: 'tmux で再開' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: '内蔵' })).toHaveCount(0);
  await row.click();

  await expect(page.locator('.chat-message.human')).toContainText('設定ファイルの読み込みを直して');
  await expect(page.locator('.chat-message.assistant').last()).toContainText('設定ファイルの読み込みを直しました。');
  // 失敗したコマンドと編集の行数が、Claude のツールと同じ束に出る
  const tools = page.locator('.chat-view').getByRole('button', { name: /ツール 2件/ });
  await expect(tools).toContainText('1件失敗');
  await tools.click();
  await expect(page.locator('.chat-view')).toContainText('config.js');
  await expect(page.locator('.chat-role-icon[aria-label="Codex"]').first()).toBeVisible();
  await expect(page.locator('.input-textarea')).toHaveCount(0);
  await expect(page.locator('.panel-tab', { hasText: 'Review' })).toHaveCount(0);
  await expect(page.locator('.panel-tab', { hasText: 'Refs' })).toBeVisible();
  await expect(page.getByText('メッセージを選んで移動')).toBeVisible();
  await expect(page.getByText('メッセージを選んでレビュー')).toHaveCount(0);

  // 読み込み直しても履歴を取り直せる
  await page.reload();
  const tab = page.locator('.tab', { hasText: TITLE });
  await expect(tab.getByRole('img', { name: 'Codex' })).toBeVisible();
  await tab.click();
  await expect(page.locator('.topbar-current').getByRole('img', { name: 'Codex' })).toBeVisible();
  await expect(page.locator('.chat-message.human')).toContainText('設定ファイルの読み込みを直して');

  // 他のテストに残さない
  await tab.hover();
  await tab.getByRole('button', { name: '閉じる' }).click();
  await expect(tab).toHaveCount(0);
});

test('一覧のタイトルの列が狭いときは、モデル名よりタイトルを優先する', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  const row = page.locator('.home-row', { hasText: TITLE });
  await expect(row.locator('.home-model')).toBeHidden();
  const title = await row.locator('.home-row-name-text').boundingBox();
  expect(title.width).toBeGreaterThan(40);

  await page.setViewportSize({ width: 1800, height: 720 });
  await expect(row.locator('.home-model')).toBeVisible();
});
