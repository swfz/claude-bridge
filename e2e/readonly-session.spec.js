import { test, expect } from '@playwright/test';

const FIXTURE_TITLE = 'E2Eフィクスチャ: ヘルスチェック追加';

// サーバーはセッション一覧をプロセス全体でグローバルに保持し、全 WS クライアントへ
// broadcast する（1人のユーザーが1つのブラウザで使う前提の設計）。同じ fixture を
// 複数のテストから開くと readonly セッションが毎回新規に作られ蓄積してしまうため、
// 「開く→会話が見える→ホームに戻ってもタブが残る」を1テストにまとめて検証する。
test('行をクリックすると readonly セッションが開き、会話が見え、ホームに戻ってもタブは残る', async ({ page }) => {
  await page.goto('/');

  const row = page.locator('.home-row', { hasText: FIXTURE_TITLE });
  await expect(row).toBeVisible();
  await row.click();

  // readonly セッションが開くとチャットビューに切り替わる
  await expect(page.locator('.chat-view')).toBeVisible();
  await expect(page.locator('.chat-message.human').first()).toContainText('claude-bridge の E2E テスト用 fixture です');
  await expect(page.locator('.chat-message.assistant').first()).toContainText(
    'ヘルスチェックのエンドポイントを追加します',
  );

  // 閲覧タブは tmux に繋がっていないので、送信ボタンの横に「未接続 · tmux で再開」が出る
  // （fixture のセッションは起動していない＝stopped。詳しい説明は title）
  const notice = page.locator('.input-notice');
  await expect(notice).toContainText('未接続');
  await expect(notice.locator('.input-notice-text')).toHaveAttribute('title', /このセッションは起動していません/);
  await expect(notice.locator('button', { hasText: 'tmux で再開' })).toBeVisible();

  // サブエージェントの完了報告は「You」ではなく送り手つきの見出しで、枠と注意書きを外した本文を出す
  const handback = page.locator('.chat-message.sender-subagent');
  await expect(handback).toHaveCount(1);
  await expect(handback.locator('.chat-role')).toHaveText('Subagent · Explore');
  await expect(handback).toContainText('E2E サブエージェント報告');
  await expect(handback).not.toContainText('Subagent hand-back');

  // Artifact ツールで公開したページは、会話内のカードと最上段のリンク一覧の両方に出る
  const artifactUrl = 'https://claude.ai/code/artifact/e2e00000-0000-4000-8000-000000000001';
  const artifactCard = page.locator('.chat-message.artifact');
  await expect(artifactCard).toHaveCount(1);
  await expect(artifactCard.locator('a')).toHaveAttribute('href', artifactUrl);
  await expect(artifactCard).toContainText('E2E ヘルスチェックレポート');
  // 一覧はチャット右上の件数アイコンを押すと開く
  const strip = page.locator('.artifact-strip');
  await expect(strip.locator('.artifact-strip-toggle')).toHaveText('1');
  await strip.locator('.artifact-strip-toggle').click();
  await expect(strip.locator('a')).toHaveCount(1);
  await expect(strip.locator('a')).toHaveAttribute('href', artifactUrl);
  await expect(strip.locator('a')).toHaveAttribute('target', '_blank');

  // 実行中／終了済みの Bash 出力はチップ列に出て、クリックするとドロワーで本文が読める
  const taskStrip = page.locator('.task-strip');
  await expect(taskStrip).toBeVisible();
  const runningChip = taskStrip.locator('.task-chip-running', { hasText: 'transforming modules...' });
  await expect(runningChip).toHaveCount(1);
  await expect(taskStrip.locator('.task-chip-done', { hasText: 'tests 12 / pass 12 / fail 0' })).toHaveCount(1);
  await runningChip.click();
  const shellDrawer = page.locator('.shell-drawer');
  await expect(shellDrawer).toBeVisible();
  await expect(shellDrawer.locator('.shell-output-text')).toContainText('vite v5 building for production...');
  await shellDrawer.locator('.shell-drawer-close').click();
  await expect(shellDrawer).toHaveCount(0);

  // TaskStop 等で止めたもの（末尾が [killed]）は実行中にせず、失敗の赤でもなく「停止」として出す
  const killedChip = taskStrip.locator('.task-chip-done', { hasText: 'GET /preview.html 200' });
  await expect(killedChip).toHaveCount(1);
  await expect(killedChip).toHaveAttribute('title', /停止/);
  await expect(taskStrip.locator('.task-chip-running', { hasText: 'GET /preview.html 200' })).toHaveCount(0);
  await killedChip.click();
  await expect(shellDrawer.locator('.shell-badge-status')).toHaveText('停止');
  await expect(shellDrawer.locator('.shell-output-text')).not.toContainText('[killed]');
  await shellDrawer.locator('.shell-drawer-close').click();
  await expect(shellDrawer).toHaveCount(0);

  // /diff は Claude に送らず、ブリッジの差分ドロワーを開く（補完の先頭にも出る）
  const humanCount = await page.locator('.chat-message.human').count();
  const input = page.locator('.input-textarea');
  await input.fill('/dif');
  await expect(page.locator('.slash-suggestion', { hasText: '/diff' })).toBeVisible();
  await input.press('Enter');
  await expect(input).toHaveValue('/diff ');
  await input.press('Enter');
  const diffDrawer = page.locator('.diff-drawer');
  await expect(diffDrawer).toBeVisible();
  await expect(input).toHaveValue('');
  // fixture の cwd は実在しないので、git で読めない旨のエラーになる
  await expect(diffDrawer.locator('.diff-drawer-error')).toContainText('git リポジトリではない');
  await diffDrawer.locator('.diff-scope-btn', { hasText: 'このセッション' }).click();
  await expect(diffDrawer.locator('.diff-scope-btn.active')).toHaveText('このセッション');
  await expect(diffDrawer.locator('.diff-drawer-error')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(diffDrawer).toHaveCount(0);
  await expect(page.locator('.chat-message.human')).toHaveCount(humanCount);

  // ヘッダの Refs で、会話に出てきたリンクとファイルのドロワーが開く（既定はリンクタブ）
  await page.locator('.panel-tab', { hasText: 'Refs' }).click();
  const linkDrawer = page.locator('.ref-drawer');
  await expect(linkDrawer).toBeVisible();
  await expect(linkDrawer.locator('.ref-drawer-tab.active')).toContainText('リンク');
  // 会話に出てきた URL（本文・ツール入力・Artifact）の一覧
  const linkRows = linkDrawer.locator('.link-row');
  await expect(linkRows).toHaveCount(3);
  const prUrl = 'https://github.com/swfz/claude-bridge/pull/1';
  const prRow = linkRows.filter({ hasText: 'github.com' });
  await expect(prRow.locator('a')).toHaveAttribute('href', prUrl);
  await expect(prRow.locator('a')).toHaveText('claude-bridge の PR');
  const docsRow = linkRows.filter({ hasText: 'example.com' });
  await expect(docsRow).toContainText('×2');
  await expect(docsRow.locator('.link-badge', { hasText: 'WebFetch' })).toHaveCount(1);
  // WebFetch の結果から取ったタイトルがアンカーに出て、URL が出てきた行の文脈が添えられる
  await expect(docsRow.locator('.link-row-anchor')).toHaveText('E2E フェッチ結果のタイトル');
  await expect(docsRow.locator('.link-row-context')).toContainText('参考:');
  await expect(linkRows.filter({ hasText: 'claude.ai' })).toHaveCount(1);
  // fixture のリンクはすべて Claude 側の出現が先なので「Claude」に数えられ、「自分」で絞ると 0 件
  const originToggles = linkDrawer.locator('.link-drawer-origin');
  await expect(originToggles.getByRole('button', { name: 'Claude 3' })).toBeVisible();
  await expect(prRow.locator('.link-row-icon')).toHaveAttribute('title', 'Claude が探した');
  await originToggles.getByRole('button', { name: '自分 0' }).click();
  await expect(linkRows).toHaveCount(0);
  await originToggles.getByRole('button', { name: 'すべて 3' }).click();
  await expect(linkRows).toHaveCount(3);
  // 絞り込み
  await linkDrawer.locator('.link-drawer-filter').fill('github');
  await expect(linkRows).toHaveCount(1);
  // 「会話へ」でドロワーが閉じ、そのメッセージへスクロールする
  await linkRows.first().getByRole('button', { name: '会話へ' }).click();
  await expect(linkDrawer).toHaveCount(0);
  await expect(page.locator('[data-message-uuid="e2e-uuid-links"]')).toBeInViewport();

  // 再度 Refs を開いてファイルタブに切り替えると、Claude が触ったファイルの一覧が出る
  await page.locator('.panel-tab', { hasText: 'Refs' }).click();
  const fileDrawer = page.locator('.ref-drawer');
  await expect(fileDrawer).toBeVisible();
  await fileDrawer.locator('.ref-drawer-tab', { hasText: 'ファイル' }).click();
  await expect(fileDrawer.locator('.ref-drawer-tab.active')).toContainText('ファイル');
  // 切り替えても絞り込み欄にフォーカスが当たる
  await expect(fileDrawer.locator('.link-drawer-filter, .file-drawer-filter').first()).toBeFocused();
  const fileRows = fileDrawer.locator('.file-row');
  expect(await fileRows.count()).toBeGreaterThan(0);
  await expect(fileRows.filter({ hasText: 'README.md' }).locator('.file-badge', { hasText: '読 ×1' })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(fileDrawer).toHaveCount(0);

  // 📌 で返答をピン留めすると枠が付き、Refs の「ピン」タブから見返せる（「外す」で元に戻る）
  const pinTarget = page.locator('.chat-message.assistant').first();
  // ピン留めはホバーで出る操作
  await pinTarget.hover();
  await pinTarget.locator('.pin-toggle').click();
  await expect(pinTarget).toHaveClass(/pinned/);
  await page.locator('.panel-tab', { hasText: 'Refs' }).click();
  const pinDrawer = page.locator('.ref-drawer');
  await pinDrawer.locator('.ref-drawer-tab', { hasText: 'ピン' }).click();
  const pinRows = pinDrawer.locator('.pin-row');
  await expect(pinRows).toHaveCount(1);
  await expect(pinRows.first()).toContainText('ヘルスチェックのエンドポイントを追加します');
  await pinRows.first().getByRole('button', { name: '会話へ' }).click();
  await expect(pinDrawer).toHaveCount(0);
  await expect(pinTarget).toBeInViewport();
  await page.locator('.panel-tab', { hasText: 'Refs' }).click();
  await pinDrawer.locator('.pin-row').first().getByRole('button', { name: '外す' }).click();
  await expect(pinDrawer.locator('.pin-row')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(pinTarget).not.toHaveClass(/pinned/);

  // プレビューは「小窓」で Document Picture-in-Picture に移せる（ドロワーは閉じる）。
  // PiP の document は親のスクリプトから documentPictureInPicture.window で覗く
  const pipState = () =>
    page.evaluate(() => {
      const w = globalThis.documentPictureInPicture?.window;
      return w ? (w.document.querySelector('.drawer-markdown')?.textContent ?? '') : null;
    });
  const hasPip = await page.evaluate(() => 'documentPictureInPicture' in globalThis);
  if (hasPip) {
    // Preview はホバーで出るメッセージの操作
    const previewTarget = page.locator('.chat-message.assistant', { has: page.locator('.btn-header-action') }).first();
    await previewTarget.hover();
    await previewTarget.locator('.btn-header-action', { hasText: 'Preview' }).click();
    await page.locator('.drawer button', { hasText: '小窓' }).click();
    await expect(page.locator('.drawer-overlay')).toHaveCount(0);
    await expect.poll(pipState).toContain('ヘルスチェックのエンドポイントを追加します');
  }

  // 開いたセッションはサイドバーのタブとしても残る
  const tab = page.locator('.tab', { hasText: FIXTURE_TITLE });
  await expect(tab).toHaveCount(1);
  await expect(tab).toHaveClass(/active/);

  // ⌂ Home でホームに戻ってもタブ自体は消えない（閉じない限り残る）
  await page.locator('.tab-home').click();
  await expect(page.locator('.home-view')).toBeVisible();
  await expect(tab).toHaveCount(1);

  // PiP はセッションに紐づかないのでホームへ移っても残り、窓を閉じると消える
  if (hasPip) {
    await expect.poll(pipState).toContain('ヘルスチェックのエンドポイントを追加します');
    await page.evaluate(() => globalThis.documentPictureInPicture.window.close());
    await expect.poll(pipState).toBeNull();
  }
});
