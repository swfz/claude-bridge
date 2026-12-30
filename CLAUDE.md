# CLAUDE.md

Claude Code がこのリポジトリで作業する際の指針。

## プロジェクト概要

Claude Code セッションをブラウザから操作する Web ブリッジ。Express + WebSocket サーバーと React クライアントで構成。

## コマンド

```bash
pnpm dev          # ビルド + サーバー起動 (http://localhost:3000)
pnpm start        # サーバーのみ起動（ビルド済み前提）
pnpm build        # クライアントビルド
pnpm test         # テスト実行（Vitest）
pnpm test:coverage # テスト + カバレッジ計測(Vitest + v8。server/ と client/src/utils/ の lines 90% 未満で失敗。CI はこちらを実行)
pnpm test:e2e     # Playwright による E2E スモークテスト（ビルド→fixture サーバーで実行）
pnpm install:all  # 全依存インストール
pnpm setup:hooks       # inbox 配信フック（閲覧タブからの送信の受信側）を ~/.claude/settings.json に登録
pnpm setup:statusline  # レート制限表示用の statusLine tee を ~/.claude/settings.json に登録
pnpm run dev:client    # Vite dev server（クライアントのホットリロード開発用。API はサーバー側を別途起動）
pnpm run lint          # ESLint（CI でも実行）
pnpm run format:check  # Prettier の整形チェック（CI でも実行）。整形するときは pnpm run format
pnpm mutation --include <file>  # ミューテーションテスト（@mizchi/mutator）。対象を絞って使う（「テスト」の節）
# コミット時は lefthook(lefthook.yml)がステージしたファイルに ESLint と Prettier --check をかける。
# フックは pnpm install の prepare で .git/hooks に入る(core.hooksPath を設定している環境では入れない。そちらのフックから lefthook を呼ぶ)
```

## 前提ツール

- **Node.js 24+** -- バージョンはリポジトリ直下の `.node-version` が正（CI も参照）。pnpm は `package.json` の `packageManager` に合わせる（`corepack enable` 等）
- **gcc / g++ / make** -- `node-pty` のネイティブビルドに必須。`pnpm install` でビルドされる。Node を上げた後などに `node-pty` の読み込みで落ちたら `pnpm rebuild node-pty`
- **tmux** -- 任意。tmux ペイン接続・「tmux で再開」を使うときだけ必要（テストは `vi.mock` でモックするので不要）
- **`claude` CLI** -- 任意。セッションの起動・resume（実行時）にだけ必要で、テスト・E2E では使わない
- **`gh`** -- 任意。ホームのやり残し判定で PR のマージ状態を引くのに使う。無い・未ログインなら判定は `unknown`（完了扱い）に倒れる

## 環境変数

`.env` は読まない。必要なときだけ起動時に指定する。

| 変数                               | 用途                                                                                                                                                         | 既定値                       | 使う場面                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ------------------------- |
| `PORT`                             | サーバーの待ち受けポート（`server/index.js`）                                                                                                                | `3000`                       | 本番                      |
| `CLAUDE_BRIDGE_HOST`               | サーバーの待ち受けアドレス。他の端末から使うときだけ `0.0.0.0` などにする（認証が無いので、つながる端末は全員セッションを操作できる）                        | `127.0.0.1`                  | 本番                      |
| `E2E_PORT`                         | E2E 用 fixture サーバーのポート（`playwright.config.js`）。手元の 3199 が埋まっているとき逃がす                                                              | `3199`                       | E2E                       |
| `CLAUDE_BRIDGE_DIR`                | ブリッジのデータディレクトリ（inbox・レビュー・ピン・レート制限・ヒートマップのキャッシュ・走査結果と検索の SQLite）。サーバー・フック・setup スクリプト共通 | `~/.claude-bridge`           | 本番 / テスト / E2E       |
| `CLAUDE_BRIDGE_PROJECTS_DIR`       | Claude の JSONL の置き場（`CLAUDE_PROJECTS_DIR`）                                                                                                            | `~/.claude/projects`         | E2E（fixture に差し替え） |
| `CLAUDE_BRIDGE_SESSIONS_DIR`       | Claude のセッションステータスファイルの置き場（`<pid>.json`）                                                                                                | `~/.claude/sessions`         | E2E（fixture に差し替え） |
| `CLAUDE_BRIDGE_CODEX_DIR`          | Codex のデータディレクトリ（会話ログ `sessions/` と名前の索引）。未設定なら `CODEX_HOME`                                                                     | `~/.codex`                   | E2E（fixture に差し替え） |
| `CLAUDE_BRIDGE_SHELL_TASKS_ROOT`   | Bash 出力ファイル（`tasks/<taskId>.output`）の起点（`SHELL_TASKS_ROOT`）                                                                                     | `<os.tmpdir()>/claude-<uid>` | E2E（fixture に差し替え） |
| `CLAUDE_BRIDGE_WATCH_INTERVAL`     | `scripts/hooks/bridge-watch.js` の inbox ポーリング間隔（秒）                                                                                                | `5`                          | 本番（フック）            |
| `CLAUDE_BRIDGE_FORK_PARENT_RESUME` | `0` で `/branch` の分岐元を tmux で再開せず閲覧タブで開く                                                                                                    | 未設定（tmux で再開）        | E2E                       |
| `CLAUDE_BRIDGE_DISABLE_GH`         | `1` で `gh` を呼ばず PR 状態を常に `unknown` にする                                                                                                          | 未設定（`gh` を呼ぶ）        | テスト / E2E              |

## アーキテクチャ

- `server/` -- Node.js (ESM)。Express + ws で WebSocket サーバーを提供
- `client/` -- React + Vite。ビルド成果物は `client/dist/` に出力され、サーバーが配信
- `test/` -- Vitest によるテスト（設定は `vitest.config.js`）

### 触る前に読むドキュメント

実装の詳細（実測した Claude Code の挙動、そうしている理由、WS メッセージの形、localStorage のキー）は `docs/` に機能ごとに分けてある。**下の一覧のファイルを変更・調査する前に、対応するドキュメントを必ず読む**（理由を知らずに直すと、過去に直した不具合が戻る）。複数の行に当たるときは全部読む。

- **[docs/server-core.md](docs/server-core.md)** -- PTY / tmux への接続と送信、JSONL の読み取りと監視、新規作成・再開、保存、起動中一覧
  - server: `index.js` `session.js` `tmux-session.js` `vim-mode.js` `jsonl-watcher.js` `jsonl-utils.js` `jsonl-incremental.js` `session-scan.js` `scan-store.js` `claude-sessions.js` `claude-session-meta.js` `session-summary.js` `new-session.js` `resume-cwd.js` `open-session.js` `origin.js` `storage.js` `running-sessions.js`
  - client: `NewSessionDialog` `utils/recentDirs.js`
- **[docs/session-lifecycle.md](docs/session-lifecycle.md)** -- 再起動後の復元、`/branch`・`/clear` への追従、サイドバーの Fork（親子関係を持たせた新規セッション）、閲覧タブ → tmux タブの置き換え
  - server: `open-tabs.js` `fork-parent.js` `tab-replace.js` `child-name.js` `child-session.js` `pane-restore.js`
  - client: `RestorableBanner` `utils/sessionSwitch.js` `utils/tabReplace.js`
- **[docs/tui-prompts.md](docs/tui-prompts.md)** -- 画面テキストを読む機能: 選択肢プロンプト、`/btw` の回答、形式のずれの検知
  - server: `choice-prompt.js` `choice-keys.js` `btw-overlay.js` `format-drift.js`
  - client: `ChoicePrompt` `BtwOverlay` `DriftNotice`
- **[docs/tasks.md](docs/tasks.md)** -- サブエージェントと実行中シェルの一覧・中身
  - server: `subagent-tasks.js` `shell-tasks.js`
  - client: `TaskStrip` `SubagentDrawer` `ShellOutputDrawer`
- **[docs/chat.md](docs/chat.md)** -- チャット本文、作業中の表示、入力欄、ファイル添付、スラッシュコマンド補完
  - server: `attachments.js` `slash-commands.js`
  - client: `App` `ChatView` `FilePreview` `WorkingIndicator` `InputBar` `ArtifactStrip` `SessionIdLink` `ChatLinkProvider` `hooks/useStickToBottom.js` `utils/toolLines.js` `utils/working.js` `utils/sessionIdRef.js` `utils/remarkSessionIds.js` `utils/remarkInlineRefs.js`
- **[docs/sidebar-topbar.md](docs/sidebar-topbar.md)** -- サイドバーのタブとグループ、トップバー、使用量メーター、statusLine tee
  - server: `tab-title.js` `rate-limits.js` `scripts/statusline/`
  - client: `SessionTabs` `TabHoverCard` `TopBar` `UsageMeter` `SessionIdCopy` `utils/tabGroups.js` `utils/tabOrder.js` `utils/contextUsage.js`
- **[docs/home.md](docs/home.md)** -- ホーム画面、やり残し判定、活動パネル、セッション詳細
  - server: `search-index.js` `session-artifacts.js` `session-completion.js` `pr-state.js` `session-turns.js` `session-insight.js` `session-recent.js` `activity-heatmap.js`（AI 稼働時間の推定は [docs/ai-active-time.md](docs/ai-active-time.md) も読む）
  - client: `HomeView` `HomeArtifactChips` `SessionSearchDialog` `SessionSearchContext` `RecentPeek` `ActivityPanel` `SessionDetailDrawer` `SessionInsight` `utils/sessionInsight.js` `utils/completionState.js` `utils/heatmap.js` `utils/highlight.js`
- **[docs/codex.md](docs/codex.md)** -- Codex の会話の閲覧（一覧・閲覧タブ。送信は無い）
  - server: `codex-files.js` `codex-messages.js` `codex-sessions.js`
  - client: `AgentIcon` `utils/agentLabel.js`
- **[docs/analytics.md](docs/analytics.md)** -- Analytics 画面、週間カレンダー、連続稼働の数え方
  - server: `analytics.js` `approvals.js` `skill-cost.js`
  - client: `AnalyticsView` `CalendarView` `LongRunTraits` `SkillCostTable` `utils/analytics.js` `utils/calendar.js` `utils/longRunTraits.js`
- **[docs/diff-drawer.md](docs/diff-drawer.md)** -- `/diff` の差分、コミット・ターンの差分、行への指摘、`path:行` からのジャンプ
  - server: `session-diff.js` `session-diff-sources.js`
  - client: `DiffDrawer` `DiffPip` `DiffJumpContext` `hooks/usePipWindow.js` `hooks/useResizableWidth.js` `utils/diff*.js` `utils/fileLineRef.js`
- **[docs/refs-drawer.md](docs/refs-drawer.md)** -- リンク・ファイル・ピンの一覧
  - client: `RefDrawer` `LinkList` `FileList` `PinList`
- **[docs/preview-review.md](docs/preview-review.md)** -- ファイルプレビュー、小窓、レビューの送信と配信フック、キーボード操作（ピックモード）、ファイラ
  - server: `scripts/hooks/`
  - client: `PreviewDrawer` `PreviewPip` `PreviewContent` `ReviewDraftPanel` `FileExplorer` `ShortcutHints` `hooks/usePreviewSource.js` `hooks/useGlobalKeys.js` `hooks/useNumberPick.js` `utils/numberPick.js`

画面の見た目の決まり（色の役割・部品・確認項目）は `.claude/rules/design.md` にあり、`client/src/` の CSS / JSX を読み書きすると自動で読み込まれる（読み込まれていなければ自分で読む）。

### ドキュメントの更新

- 挙動を変えたら、同じ PR で対応する `docs/` を直す。**この CLAUDE.md には詳細を書き足さない**（毎回読み込まれるため）。ここに足すのは、どの作業にも効く決まりと、上の一覧の項目だけ
- 新しいモジュール・コンポーネントを作ったら、上の一覧にファイル名を足す。当てはまる機能が無ければ `docs/` に新しいファイルを作る
- コードを読めば分かることは書かない。書くのは、実測した外部の挙動・そうした理由・やってはいけないこと・既知の限界

## コーディング規約

- サーバーは ESM (`"type": "module"`)
- `execSync` は使わない。非同期 (`execAsync = promisify(exec)`) を使用
- 重複コードは `jsonl-utils.js` 等の共通モジュールに集約する
- React フック: 条件分岐やリターンより前に呼ぶ (Rules of Hooks)
- テストは Vitest の `describe`/`it` を `vitest` から import して使う（globals は使わない）。アサーションは `node:assert` のまま

## セキュリティ

- `/preview` エンドポイント: `path.resolve()` で正規化、`lstatSync()` でシンボリックリンク拒否。`res.sendFile()` は `dotfiles: 'allow'` を明示する（既定の `'ignore'` だと `.claude/worktrees/` 配下＝git worktree のファイルが 404 になる。到達範囲はサンドボックス判定で絞っている）。代わりに `sensitive-paths.js` の `isSensitivePath()` が資格情報の置き場（`.ssh` / `.aws` / `.gnupg` / `.kube` / `.docker` / `.azure` の配下、`.netrc` / `.git-credentials` / `.npmrc` / `.pypirc` / `.credentials.json` / `.env*`、`.config/gh` / `.config/gcloud` / `.git/config` など。比較は小文字化してから）を 403 で拒否する（`/file-exists` も同じ判定なのでボタンも出ない）
- tmux コマンド: paneId は `validatePaneId()` で `%<数字>` 形式を検証してからシェルに渡す
- `escapeForShell()` でテキストをシングルクォートエスケープ
- 選択肢プロンプトへ送るキーは `choice-keys.js` のホワイトリストのみ（数字1桁と `Enter` / `Escape` / `Tab` / `BTab` / `Space` / 矢印）。tmux では数字を `-l` でリテラル送信し、それ以外はキー名として渡す
- 自由入力のテキストは `sanitizeChoiceText()` で改行を空白に潰して 2000 文字に切る（改行がそのまま届くと Enter＝確定として解釈されるため）。tmux へはさらに `escapeForShell()` を通す
- WebSocket 認証はなし（ローカル前提）。ただし別のサイトを開いたブラウザからの接続は、`origin.js` の `isCrossOrigin()`（Origin と Host の照合）で断る。添付のアップロードも同じ判定。待ち受けは既定で `127.0.0.1` だけ。Host は `isAllowedHost()` で localhost・IP アドレス・`CLAUDE_BRIDGE_HOST` に限る（DNS リバインディング対策。HTTP と WebSocket の両方）
- inbox: `appendInbox()` の sessionId は `/^[\w-]+$/` で検証（パストラバーサル対策）。ファイルは `0600`。**平文保存のため機微情報を送らない**
- フック登録（`setup:hooks`）は `~/.claude/settings.json` を**既存設定を壊さずマージ**（claude-bridge 由来は marker で除去して再追加）

## テスト

```bash
pnpm test
```

テストファイルは `test/` 配下。tmux コマンドのモックには `vi.mock()` を使用（`vi.mock` はファイル先頭へ巻き上げられる。モック対象を読み込むモジュールは、ファクトリが参照する変数を宣言した後に `await import()` する）。

カバレッジは v8 で `server/index.js`（テストから読み込まないエントリポイント）を母数から外している。

テスト追加時:

- ユニットテストは純粋関数から。外部依存は `vi.mock` でモック
- ファイル監視のテストは `tmpdir` + 実ファイル書き込みで
- WebSocket テストは `ws` ライブラリで軽量サーバーを立てて結合テスト

### ミューテーションテスト（pnpm mutation）

`@mizchi/mutator` でコードを少しずつ書き換え（`>=` → `>` など）、テストが落ちるかを見る。カバレッジでは分からない「実行しているが検証していない」箇所が分かるので、リファクタリングの前後やテストを足すときに使う。

- 全体は重いので対象を絞る: `pnpm mutation --include client/src/utils/numberPick.js`（1 ファイル数十秒）、`pnpm mutation --since main`（差分だけ）
- 設定は `mutator.config.js`（対象は `server/**/*.js` と `client/src/utils/**/*.js`、`server/index.js` は除外）。キャッシュとレポートは `.mutator/`（git 管理外）
- 生き残ったミュータントの一覧とキーは `--reporter agent`。意味の変わらない（等価な）ものは `npx mutator accept <key> --reason "..."` で `mutator.accepted.json` に記録する
- CI では回さない
