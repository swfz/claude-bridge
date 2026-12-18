import { test, expect } from '@playwright/test';

// fixture: e2e/fixtures/projects/-home-e2e-fixture-project/e2e-fixture-session-1.jsonl
const FIXTURE_TITLE = 'E2Eフィクスチャ: ヘルスチェック追加';
const FIXTURE_CWD_BASE = 'fixture-project';
const FIXTURE_SECOND_TITLE = 'レート制限メーターの表示がずれているので直してください';
const FIXTURE_THIRD_TITLE = 'ビルド時間を短縮したい';
const FIXTURE_FOURTH_TITLE = 'ログの保存期間をどうするか相談したい';
const FIXTURE_ARTIFACT_URL = 'https://claude.ai/code/artifact/e2e00000-0000-4000-8000-000000000001';

test.describe('ホーム画面', () => {
  test('直近セッション一覧に fixture のタイトルと cwd が表示される', async ({ page }) => {
    await page.goto('/');

    // WS 接続後にヘッダーの接続状態が connected になる（接続中は緑の点だけで文字は出さない）
    await expect(page.locator('.connection-status.connected')).toBeVisible();
    await expect(page.locator('.connection-status')).not.toContainText('Disconnected');

    const row = page.locator('.home-row', { hasText: FIXTURE_TITLE });
    await expect(row).toBeVisible();
    await expect(row.locator('.home-card-path')).toContainText(FIXTURE_CWD_BASE);
  });

  test('直近セッション一覧に 2 件目の fixture も表示される', async ({ page }) => {
    await page.goto('/');

    const row = page.locator('.home-row', { hasText: FIXTURE_SECOND_TITLE });
    await expect(row).toBeVisible();
    await expect(row.locator('.home-card-path')).toContainText('second-project');
  });

  test('公開した Artifact のリンクが直近セッションの行に出る', async ({ page }) => {
    await page.goto('/');

    const row = page.locator('.home-row', { hasText: FIXTURE_TITLE });
    const chips = row.locator('.home-artifact-chip');
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toHaveAttribute('href', FIXTURE_ARTIFACT_URL);
    await expect(chips.first()).toHaveAttribute('title', /E2E ヘルスチェックレポート/);
  });

  test('活動パネルが草・棒（日別・週別・月別）・曜日を切り替えられる', async ({ page }) => {
    await page.goto('/');

    const activity = page.locator('.activity');
    await expect(activity).toBeVisible();

    // 集計が届くまでは「集計中…」。届いたら 53 週分の列が出る
    await expect(activity.locator('.activity-week')).toHaveCount(53, { timeout: 30_000 });
    // 1 年分の升目（先頭の週は曜日合わせで欠ける日がある）
    expect(await activity.locator('.activity-week .activity-cell').count()).toBeGreaterThanOrEqual(365);

    // 粒度の切り替えは「棒」を選んでいる間だけ出る
    await expect(activity.getByRole('button', { name: '日別' })).toHaveCount(0);
    await activity.getByRole('button', { name: '棒', exact: true }).click();

    // 日別: 1 日 1 本の棒
    await activity.getByRole('button', { name: '日別' }).click();
    await expect(activity.locator('.activity-bar-slot')).toHaveCount(365);

    // 週別・月別: 畳んだ分だけ本数が減る（日数はローカル TZ 次第なので下限だけ見る）
    await activity.getByRole('button', { name: '週別' }).click();
    const weeklyBars = await activity.locator('.activity-bar-slot').count();
    expect(weeklyBars).toBeGreaterThan(50);
    expect(weeklyBars).toBeLessThan(60);

    await activity.getByRole('button', { name: '月別' }).click();
    const monthlyBars = await activity.locator('.activity-bar-slot').count();
    expect(monthlyBars).toBeGreaterThan(11);
    expect(monthlyBars).toBeLessThan(15);

    // 並べる: メッセージ / トークン / 稼働時間の 3 段が同じ本数で縦に並ぶ。単一指標を選ぶと戻る
    await activity.getByRole('button', { name: '並べる' }).click();
    const stackRows = activity.locator('.activity-stack-row[data-metric]');
    await expect(stackRows).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      await expect(stackRows.nth(i).locator('.activity-bar-slot')).toHaveCount(monthlyBars);
    }
    await activity.getByRole('button', { name: '稼働時間' }).click();
    await expect(activity.locator('.activity-stack')).toHaveCount(0);
    await expect(activity.locator('.activity-bar-slot')).toHaveCount(monthlyBars);

    // 曜日別: 月〜日の 7 行
    await activity.getByRole('button', { name: '曜日' }).click();
    const weekdayRows = activity.locator('.activity-weekday-row');
    await expect(weekdayRows).toHaveCount(7);
    await expect(weekdayRows.first().locator('.activity-weekday-label')).toHaveText('月');

    // メトリック切替はビューをまたいで効く（fixture の活動量には依存しない）
    await activity.getByRole('button', { name: 'トークン' }).click();
    await expect(activity.locator('.activity-segment.active')).toHaveText(['トークン', '曜日']);

    await activity.getByRole('button', { name: '草' }).click();
    await expect(activity.locator('.activity-week')).toHaveCount(53);
  });

  test('活動グラフの棒をクリックすると直近一覧がその期間に絞られる', async ({ page }) => {
    await page.goto('/');

    const activity = page.locator('.activity');
    await expect(activity.locator('.activity-week')).toHaveCount(53, { timeout: 30_000 });
    await activity.getByRole('button', { name: '棒', exact: true }).click();
    await activity.getByRole('button', { name: '日別' }).click();

    // fixture の活動は 2 日ぶん。どのローカル TZ でも 2 日に分かれる（25 時間差）ので、
    // 「活動のある棒のうち古い方」＝ 1 件目の fixture の日、と特定できる
    const activeBars = activity.locator('.activity-bar-slot[title*="メッセージ"]');
    await expect(activeBars).toHaveCount(2);
    await expect(activeBars.first()).toHaveAttribute('title', /^8\/\d+/);
    await activeBars.first().click();

    // その日に活動したセッションだけが一覧に残る
    await expect(page.locator('.home-period-chip')).toBeVisible();
    // 活動パネルの見出しは合計の代わりに絞り込み中の期間を出す
    await expect(activity.locator('.activity-filtering')).toContainText('で絞り込み中');
    await expect(page.locator('.home-row', { hasText: FIXTURE_TITLE })).toBeVisible();
    await expect(page.locator('.home-row', { hasText: FIXTURE_SECOND_TITLE })).toHaveCount(0);

    // × で解除すると日数モードに戻り、両方の fixture が並ぶ
    await page.locator('.home-period-clear').click();
    await expect(page.locator('.home-period-chip')).toHaveCount(0);
    await expect(page.locator('.home-row', { hasText: FIXTURE_SECOND_TITLE })).toBeVisible();
  });

  test('直近一覧にやり残し判定のバッジが出て、状態で絞り込める', async ({ page }) => {
    await page.goto('/');

    // fixture 1・2 はターンを終えて編集なし・最後の応答が質問ではない＝相談のみ、
    // 3 はツール実行中のまま止まっている＝途中で終了、4 は編集なしで質問で終わっている＝回答待ち
    const consult = page.locator('.home-row', { hasText: FIXTURE_TITLE });
    const interrupted = page.locator('.home-row', { hasText: FIXTURE_THIRD_TITLE });
    const asking = page.locator('.home-row', { hasText: FIXTURE_FOURTH_TITLE });
    await expect(consult.locator('.home-completion')).toHaveText('相談のみ');
    await expect(consult.locator('.home-completion')).toHaveAttribute('title', /最後の応答は質問ではない/);
    await expect(interrupted.locator('.home-completion')).toHaveText('途中で終了');
    await expect(interrupted.locator('.home-completion')).toHaveAttribute('title', /ツールの実行中に止まった/);
    await expect(asking.locator('.home-completion')).toHaveText('回答待ち');
    await expect(asking.locator('.home-completion')).toHaveAttribute('title', /最後の応答が質問で終わっている/);

    // 途中で終了の行は応答の代わりに離席要約（現状）を出す
    await expect(interrupted.locator('.home-row-away-label')).toHaveText('現状');
    await expect(interrupted).toContainText('次はビルドを流し直して計測してください');
    await expect(consult.locator('.home-row-away-label')).toHaveCount(0);

    // 状態ごとの件数はプルダウン 1 つに畳んである
    const filter = page.locator('select.home-completion-filter');
    await expect(filter.locator('option', { hasText: '途中で終了 1' })).toHaveCount(1);
    await expect(filter.locator('option', { hasText: '相談のみ 2' })).toHaveCount(1);
    await expect(filter.locator('option', { hasText: '回答待ち 1' })).toHaveCount(1);
    await expect(filter.locator('option', { hasText: '完了 0' })).toHaveCount(1);

    await filter.selectOption({ label: '途中で終了 1' });
    await expect(page.locator('.home-row')).toHaveCount(1);
    await expect(interrupted).toBeVisible();

    // 「すべて」に戻すと解除
    await filter.selectOption('');
    await expect(consult).toBeVisible();
    await expect(interrupted).toBeVisible();

    await filter.selectOption({ label: '回答待ち 1' });
    await expect(page.locator('.home-row')).toHaveCount(1);
    await expect(asking).toBeVisible();
  });

  test('直近一覧の行の「詳細」でターン詳細のパネルが開く', async ({ page }) => {
    await page.goto('/');

    const row = page.locator('.home-row', { hasText: FIXTURE_SECOND_TITLE });
    await row.hover();
    await row.getByRole('button', { name: '詳細' }).click();

    const detail = page.locator('.session-detail');
    await expect(detail).toBeVisible();
    await expect(detail.locator('.session-turn')).toHaveCount(1);
    await expect(detail.locator('.session-turn-prompt')).toHaveText(FIXTURE_SECOND_TITLE);
    await expect(detail.locator('.session-detail-cwd')).toHaveText('/home/e2e/second-project');

    // 背景のクリックで閉じる
    await page.locator('.session-detail-overlay').click({ position: { x: 10, y: 10 } });
    await expect(detail).toHaveCount(0);
  });

  test('直近一覧の行の 💬 にホバーすると直近のやりとりがポップオーバーで出る', async ({ page }) => {
    await page.goto('/');

    const row = page.locator('.home-row', { hasText: FIXTURE_SECOND_TITLE });
    const peekButton = row.getByRole('button', { name: '直近のやりとり' });
    await peekButton.hover();

    // ポップオーバーは body 直下に portal で出る
    const peek = page.locator('.recent-peek');
    await expect(peek).toBeVisible();
    await expect(peek.locator('.recent-peek-turn.user .recent-peek-text')).toHaveText(FIXTURE_SECOND_TITLE);
    await expect(peek.locator('.recent-peek-turn.claude .recent-peek-text')).toHaveText(
      '表示崩れの原因を確認し、CSS を修正しました。',
    );

    // クリックで固定表示。行の onClick には伝播しない（セッションは開かない）
    await peekButton.click();
    await expect(peek).toHaveClass(/pinned/);
    await page.mouse.move(5, 5);
    await expect(peek).toBeVisible();
    await expect(page.locator('.home-view')).toBeVisible();

    // Esc で閉じる
    await page.keyboard.press('Escape');
    await expect(peek).toHaveCount(0);
  });

  test('詳細を開いたまま共有モードにすると、センシティブ指定のセッションの詳細は隠れる', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-08-10T09:30:00.000Z'));
    await page.addInitScript(() =>
      localStorage.setItem('homeSensitiveSessions', JSON.stringify(['e2e-fixture-session-1', 'e2e-fixture-session-2'])),
    );
    await page.goto('/');
    const detail = page.locator('.session-detail');

    const row = page.locator('.home-row', { hasText: 'second-project' });
    await row.hover();
    await row.getByRole('button', { name: '詳細' }).click();
    await expect(detail).toBeVisible();
    await page.keyboard.press('Alt+Shift+S');
    await expect(detail).toHaveCount(0);
    await page.keyboard.press('Alt+Shift+S');
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Analytics' }).click();
    await page.locator(`.cal-seg[title*="${FIXTURE_TITLE}"]`).click({ timeout: 30_000 });
    await expect(detail).toBeVisible();
    await page.keyboard.press('Alt+Shift+S');
    await expect(detail).toHaveCount(0);
  });

  test('Analytics を起動のしかたとプロジェクトで絞り込むと、数字とカレンダーが揃って変わり、位置は動かない', async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date('2026-08-10T09:30:00.000Z'));
    // 件数を決めて比べるので、集計の応答だけ差し替える
    const cell = (minutes, activeMs) => ({
      stretches: minutes.map((m) => m * 60_000),
      commits: 0,
      prs: 0,
      activeMs,
      models: {},
      approvals: [['merge', 120_000]],
      skills: { deliver: [1, 2] },
      skillListing: { s1: 2 },
      skillExec: { deliver: [300, 3] },
      // 人が介入するまでの区間: 20 分走って次の指示（done）、1 分で許可
      runs: [
        [20 * 60_000, 4],
        [60_000, 0],
      ],
    });
    const session = (sessionId, project, headless, day) => ({
      sessionId,
      projectDir: `-home-e2e-${project}`,
      cwd: `/home/e2e/${project}`,
      headless,
      days: { '2026-08-10': day },
    });
    const old = session('y', 'old-project', false, cell([30], 36_000_000));
    old.days = { '2026-01-05': { ...cell([30], 36_000_000), skills: { blog: [4, 0] } } };
    await page.routeWebSocket(/.*/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (!String(message).startsWith('{"type":"analytics"')) return ws.send(message);
        ws.send(
          JSON.stringify({
            type: 'analytics',
            from: '2026-01-05',
            sessions: [
              session('e2e-fixture-session-1', 'fixture-project', false, cell([1, 20], 3_600_000)),
              session('x', 'cron-project', true, cell([2, 2, 2], 7_200_000)),
              old,
            ],
            longTurns: [],
            skillListings: { s1: { deliver: 40, blog: 100, idle: 10 } },
            generatedAt: '2026-08-10T09:30:00.000Z',
          }),
        );
      });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Analytics' }).click();
    const view = page.locator('.analytics-view');
    const tile = (metric) => view.locator(`.analytics-tile[data-metric="${metric}"] .analytics-tile-value`);
    const project = view.getByLabel('プロジェクト', { exact: true });
    const launch = view.getByRole('group', { name: '起動のしかた' });
    const positions = () =>
      page.evaluate(() => {
        globalThis.document.querySelector('.analytics-view').scrollTop = 0;
        const rectOf = (s) => globalThis.document.querySelector(s).getBoundingClientRect();
        return [
          '.analytics-slice',
          '.analytics-heat',
          '.analytics-tiles',
          '.analytics-autonomy',
          '.cal-scroll',
          '.analytics-blocks',
        ].map((s) => [s, rectOf(s).top, rectOf(s).height]);
      });

    await expect(tile('turns')).toHaveText('2');
    await expect(view.locator('.cal-seg')).not.toHaveCount(0, { timeout: 30_000 });
    const before = await positions();
    const block = (title) =>
      view.locator('.analytics-block').filter({ has: page.getByRole('heading', { name: title }) });
    await expect(block('承認だけの返事')).toContainText('指示の 50.0% · 返すまで中央値 2.0分');
    await expect(block('スキルの利用').locator('.analytics-bar-value')).toHaveText('6');
    // 週ごとの自律度: 今週は対話の 1 セッション分（claude -p は混ぜない）。区間 21 分のうち 20 分が 15 分以上
    const thisWeekRow = view.locator('.analytics-autonomy-row[data-week="2026-08-10"]');
    await expect(thisWeekRow.locator('.num')).toHaveText(['11分', '20分', '95.2%', '1']);
    await expect(thisWeekRow.locator('.analytics-intervention-0')).toHaveCount(1);
    await expect(view.locator('.analytics-autonomy-row[data-week]')).toHaveCount(12);

    // スキルのコスパ: 既定は比の小さい順（未使用が先）。見出しのクリックで並べ替え、表の高さは変わらない
    const cost = block('スキルのコスパ');
    const costNames = cost.locator('.skill-cost-body .skill-cost-row .name');
    await expect(costNames).toHaveText(['blog', 'idle', 'deliver']);
    await expect(cost.locator('.analytics-note')).toContainText('未使用 2 件 · 440（一覧の 73.3%）');
    await expect(cost.locator('.skill-cost-row', { hasText: 'deliver' }).locator('.ratio')).toHaveText('3.75');
    // クリックで表までスクロールするので、高さと幅で比べる
    const tableSize = async () => {
      const { width, height } = await cost.locator('.skill-cost-table').boundingBox();
      return { width, height };
    };
    const tableBox = await tableSize();
    await cost.getByRole('columnheader', { name: /^固定/ }).click();
    await expect(costNames).toHaveText(['blog', 'deliver', 'idle']);
    await cost.getByRole('columnheader', { name: /^固定/ }).click();
    await expect(costNames).toHaveText(['idle', 'deliver', 'blog']);
    expect(await tableSize()).toEqual(tableBox);

    // 一番上の期間を全期間にすると、数字と内訳が揃って変わり、位置は変わらない
    const period = view.getByRole('group', { name: '期間', exact: true });
    await period.getByRole('button', { name: '全期間' }).click();
    await expect(block('スキルの利用').locator('.analytics-bar-value')).toHaveText(['6', '4']);
    await expect(block('プロジェクト別の AI 稼働').locator('.analytics-bar-label')).toHaveText([
      'old-project',
      'cron-project',
      'fixture-project',
    ]);
    await expect(tile('turns')).toHaveText('3');
    expect(await positions()).toEqual(before);
    await expect(period.getByLabel('開始日')).toHaveValue('2026-01-05');
    await expect(period.getByLabel('前の期間')).toBeDisabled();

    // 日付を自由に指定できる。終わりが期間の外（8/10）なら 1 月の分だけになる
    await period.getByLabel('終了日').fill('2026-01-31');
    await expect(tile('turns')).toHaveText('1');
    await expect(block('スキルの利用').locator('.analytics-bar-value')).toHaveText('4');
    // 記録より前の日付は反映せず、離れると元に戻る
    await period.getByLabel('終了日').fill('2025-12-31');
    await expect(tile('turns')).toHaveText('1');
    await period.getByLabel('終了日').blur();
    await expect(period.getByLabel('終了日')).toHaveValue('2026-01-31');
    await period.getByRole('button', { name: '今週' }).click();
    // 終了日を開始日より前にすると、開始日も同じ日に動く。打ち直せば元の開始日に戻る
    await period.getByLabel('終了日').fill('2026-08-05');
    await expect(period.getByLabel('開始日')).toHaveValue('2026-08-05');
    await period.getByLabel('終了日').fill('2026-08-12');
    await expect(period.getByLabel('開始日')).toHaveValue('2026-08-10');
    // ずらした先が今週を越えるなら進めない
    await period.getByLabel('次の期間').click();
    await expect(period.getByLabel('開始日')).toHaveValue('2026-08-13');
    await expect(period.getByLabel('次の期間')).toBeDisabled();
    await period.getByRole('button', { name: '今週' }).click();
    await expect(block('スキルの利用').locator('.analytics-bar-value')).toHaveText('6');
    expect(await positions()).toEqual(before);

    await launch.getByRole('button', { name: 'claude -p' }).click();
    await expect(tile('turns')).toHaveText('3');
    await expect(tile('activeMs')).toHaveText('2.0h');
    await expect(view.locator('.cal-count')).toHaveText('0 セッション');
    expect(await positions()).toEqual(before);

    await project.selectOption('fixture-project');
    await expect(tile('turns')).toHaveText('0');
    await launch.getByRole('button', { name: '対話' }).click();
    await expect(tile('turns')).toHaveText('2');
    await expect(tile('activeMs')).toHaveText('1.0h');
    await expect(view.locator('.cal-count')).toHaveText('1 セッション');
    expect(await positions()).toEqual(before);

    // 共有モードでは、センシティブ指定のセッションしか無いプロジェクトを選択肢に出さず、選択も外れる
    await page.evaluate(() => localStorage.setItem('homeSensitiveSessions', JSON.stringify(['e2e-fixture-session-1'])));
    await page.reload();
    await expect(project.locator('option')).toHaveText([
      'すべてのプロジェクト',
      'old-project',
      'cron-project',
      'fixture-project',
    ]);
    await project.selectOption('fixture-project');
    await page.keyboard.press('Alt+Shift+S');
    await expect(project.locator('option')).toHaveText(['すべてのプロジェクト', 'old-project', 'cron-project']);
    await expect(project).toHaveValue('');
  });

  // 帯のクリックは readonly セッションを開く（サーバーにセッションが残る）ので、このファイルの最後に置く
  test('Analytics のカレンダーで fixture の活動が帯として出て、クリックで詳細から閲覧が開く', async ({ page }) => {
    // fixture は 2026-08-10 の活動。どの TZ でもその週が「今週」になる時刻に固定する
    await page.clock.setFixedTime(new Date('2026-08-10T09:30:00.000Z'));
    await page.goto('/');

    await expect(page.locator('.activity').getByRole('button', { name: 'カレンダー' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Analytics' }).click();
    const activity = page.locator('.analytics-view');

    // 上段は 5 指標 × 12 週のヒートマップ。マスを押すとその週に切り替わる
    await expect(activity.locator('.analytics-heat-cell')).toHaveCount(60);
    const longTurns = activity.locator('.analytics-heat-row[data-metric="longTurns"] .analytics-heat-cell');
    await expect(longTurns.last()).toHaveClass(/selected/);
    await longTurns.nth(10).click();
    await expect(longTurns.nth(10)).toHaveClass(/selected/);
    await expect(activity.getByLabel('開始日')).toHaveValue('2026-08-03');
    await expect(activity.getByLabel('終了日')).toHaveValue('2026-08-09');
    await expect(activity.locator('.cal-week')).toContainText('2026/8/3');
    await longTurns.last().click();

    // カレンダーは畳めて、リロードしても畳んだまま
    const calendarToggle = activity.getByRole('button', { name: 'カレンダー' });
    await calendarToggle.click();
    await expect(activity.locator('.cal-scroll')).toHaveCount(0);
    await page.reload();
    await expect(calendarToggle).toHaveAttribute('aria-expanded', 'false');
    await calendarToggle.click();

    // 1 週間 = 7 列
    await expect(activity.locator('.cal-day')).toHaveCount(7);

    const segment = activity.locator(`.cal-seg[title*="${FIXTURE_TITLE}"]`);
    await expect(segment).toHaveCount(1, { timeout: 30_000 });
    await expect(segment).toHaveAttribute('title', /fixture-project/);
    // 発言のあった枠は左端に濃淡が付く
    await expect(segment.locator('.cal-density')).not.toHaveCount(0);
    await expect(activity.locator('.cal-legend')).toContainText('fixture-project');

    // 前の週には fixture の活動が無い
    await activity.getByRole('button', { name: '前の期間' }).click();
    await expect(activity.locator('.cal-count')).toHaveText('0 セッション');
    await activity.getByRole('button', { name: '今週', exact: true }).click();
    await expect(segment).toHaveCount(1);

    // 色分けを「調査 / 実装」に切り替えると、帯の中が 10 分枠ごとに塗られ凡例が時間の内訳になる
    await activity.getByRole('button', { name: '調査 / 実装' }).click();
    await expect(segment).toHaveClass(/phase/);
    await expect(segment.locator('.cal-phase')).not.toHaveCount(0);
    await expect(activity.locator('.cal-legend')).toContainText('調査');
    await expect(activity.locator('.cal-legend')).toContainText('実装');
    await expect(activity.locator('.cal-legend')).toContainText('対話');
    await activity.getByRole('button', { name: 'プロジェクト', exact: true }).click();
    await expect(activity.locator('.cal-legend')).toContainText('fixture-project');

    // 帯のクリックはまずセッション詳細（ターン詳細）を出し、「開く」でセッションへ移る
    await segment.click();
    const detail = page.locator('.session-detail');
    await expect(detail).toBeVisible();
    await expect(detail.locator('.session-detail-title')).toHaveText(FIXTURE_TITLE);
    await expect(detail.locator('.session-turn').first()).toContainText('claude-bridge の E2E テスト用 fixture です');
    await expect(detail.locator('.session-detail-totals')).toContainText('指示 2');
    // 帯の時間に出した指示に印が付く
    await expect(detail.locator('.session-turn.target').first()).toBeVisible();

    // Esc で閉じる → もう一度開いて「開く」
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await segment.click();
    await detail.getByRole('button', { name: '開く' }).click();
    await expect(detail).toHaveCount(0);
    await expect(page.locator('.chat-view')).toBeVisible();
    await expect(page.locator('.chat-message.human').first()).toContainText(
      'claude-bridge の E2E テスト用 fixture です',
    );
  });
});
