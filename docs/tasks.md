# サブエージェントと実行中シェル

## サーバーのモジュール

- `subagent-tasks.js` -- サブエージェント（Agent ツール）の一覧 `listSubagentTasks()` とトランスクリプト読み込み `readSubagentTranscript()`。親 JSONL の走査はモジュール内キャッシュで前回オフセット以降だけ読み足す。agentId は `/^[A-Za-z0-9_-]+$/` で検証
- `shell-tasks.js` -- 実行中／終了済みの Bash 出力の一覧 `listShellTasks()` と本文読み込み `readShellTaskOutput()`。**データ源は Claude Code が Bash の出力をライブで書く `<os.tmpdir()>/claude-<uid>/<projectDir>/<claudeSessionId>/tasks/<taskId>.output`**（起点は `SHELL_TASKS_ROOT`。E2E 用に `CLAUDE_BRIDGE_SHELL_TASKS_ROOT` で差し替えられる）。**前景の Bash は実行中だけファイルが在り終了で消える／バックグラウンドは終了時に `[exited with code N]` のフッター行が付いて残る**ので、フッターの有無が `running` / `exited` の判定になる（TaskStop・セッション終了で止められたものは `[killed]` のフッターで、`exited`・`exitCode: null`・`killed: true` にし、チップ・ドロワーは失敗の赤ではなく「停止」で出す。判定と preview は末尾 4KB しか読まない）。ラベル（どの Bash か）は親 JSONL から拾う最善努力で、バックグラウンドは Bash の tool_result の冒頭の定型文 `Command running in background with ID: <taskId>` から taskId → tool_use を一意に引ける（出力先パスの文字列で判定すると、後続の別ツールの結果が同じパスを含んだときに上書きされてラベルが消える。最初の対応だけを信じる）が、**前景はファイルと tool_use を結ぶ手がかりが無いので「まだ tool_result の無い Bash」を出現順に、running のファイルを開始時刻順に並べて対応づける**（並列実行ではズレ得る）。親 JSONL の走査は subagent-tasks.js と同じくモジュール内キャッシュで前回オフセット以降だけ読み足す（`clearShellTasksCache()` で破棄）。taskId は `/^[A-Za-z0-9_-]+$/` で検証

## クライアントのコンポーネント

- `TaskStrip.jsx` -- サブエージェントタスクと実行中シェルのチップ列（入力欄の直上、選択肢カードの上）。チップは枠なしの「アイコン＋ラベル」で、実行中は回転アイコン（`TbLoader2`。サブエージェントとシェルの区別は title）・完了は薄い `TbCheck`・シェルの exit code 0 以外は `--danger` の `TbX`（`task-chip-failed`）。シェルはサブエージェントの後ろに並べる。「TASKS」のような見出しラベルは出さない。**終了済みは種別を混ぜて 1 つの折りたたみにまとめ**、3 件を超えたら「✓ 他 N 件」に畳む
- `SubagentDrawer.jsx` -- サブエージェントの会話を見せる右サイドドロワー。本文は `ChatView.jsx` の `ChatMessage`（export 済み）を操作ハンドラを渡さずに再利用する（閲覧専用）。スクロール追従も `useStickToBottom`（resetKey は `agentId`）で ChatView と同じ挙動
- `ShellOutputDrawer.jsx` -- Bash の出力を見せる右サイドドロワー。`SubagentDrawer` と同じ構造だが本文はプレーンテキストなので `<pre class="shell-output-text">`（等幅・`pre-wrap`・`overflow-wrap: anywhere`）にそのまま流す。ヘッダに taskId・状態（実行中 / 終了 code N）・末尾だけ返ってきたときの「先頭を省略」バッジ。スクロール追従は `useStickToBottom`（resetKey は `taskId`）。CSS は共通化せず `shell-drawer-*` として複製してある

### サブエージェントタスクの一覧とトランスクリプト

セッションが起動したサブエージェント（Agent ツール）を入力欄直上のチップで並べ、クリックで右サイドのドロワーに会話を出す。

- **データ源は `~/.claude/projects/<projectDir>/<claudeSessionId>/subagents/`**。`agent-<agentId>.meta.json`（`{agentType, description, toolUseId, spawnDepth}`）が一覧、`agent-<agentId>.jsonl` が会話（通常セッションと同じ形式・`isSidechain: true`）。ファイルを読むだけなので **readonly セッションでも動く**（PTY 不要）
- **完了判定は親 JSONL の tool_result**。サブエージェントが終わると親（`<claudeSessionId>.jsonl`）に meta の `toolUseId` を `tool_use_id` として持つ tool_result が書かれる。あれば `completed`、無ければ `running`。親 JSONL は数十 MB になり得るので `Map<jsonlPath, {offset, ids}>` に溜め、**追記分（前回オフセット以降）だけ読み足す**（末尾の書きかけ行は最後の改行までで打ち切る）。`toolUseId` を持たない meta（古い形式・`taskKind: in_process_teammate` のチームメイト）は判定できないので completed 扱い。**tool_result が書かれるのは「その Agent ツールを呼んだ側」の JSONL**なので、サブエージェント（チームメイト等）が起こした孫（meta に `parentAgentId`）は本体ではなく `agent-<parentAgentId>.jsonl` を見る（本体だけ見ると永久に running になる）。meta に `finished: true` があればそれだけで completed
- WS メッセージ: `list_subagent_tasks {sessionId}` → `subagent_tasks {tasks}` / `get_subagent_transcript {sessionId, agentId}` → `subagent_transcript {agentId, status, messages}`。読み先（`projectDir` / `claudeSessionId`）は `resolveClaudeTarget()` が readonly セッション自身か `jsonlWatcher.getSessionMeta()` から解決する（解決できなければ `tasks: []`）
- 一覧は作業中タブを見ている間だけ 5 秒間隔でポーリング（ホーム表示中は止める）。ドロワーは開いている agent が `running` の間だけ 4 秒間隔で会話を取り直し、タブ切替・ホーム表示で閉じる

### 実行中シェルの出力

Claude Code の TUI で Bash 実行中に見えるライブ出力（バックグラウンドなら `/tasks` から辿れるもの）を、ブラウザからも同じチップ＋ドロワーで見せる。

- **データ源は `<os.tmpdir()>/claude-<uid>/<projectDir>/<claudeSessionId>/tasks/<taskId>.output`**（`server/shell-tasks.js`）。JSONL ではなくファイルを読むだけなので **readonly セッションでも動く**（PTY 不要）
- 前景の Bash は終了するとファイルごと消えるため、チップから消えるのが正常。バックグラウンドは `[exited with code N]` のフッター付きで残る
- **`tasks/` にはバックグラウンド起動のサブエージェントも `<agentId>.output` を置く**（中身は `subagents/agent-<id>.jsonl` へのシンボリックリンク）。フッターが付かず永久に running に見えるので、一覧・本文とも `lstat` で通常ファイル以外を飛ばす（サブエージェントは `subagent-tasks.js` 側で出る）
- WS メッセージ: `list_shell_tasks {sessionId}` → `shell_tasks {sessionId, tasks}` / `get_shell_task_output {sessionId, taskId}` → `shell_task_output {sessionId, taskId, status, exitCode, text, truncated, size}`。読み先は subagent と同じ `resolveClaudeTarget()`。読めなければ `text: ''` + `error`
- 一覧は作業中タブを見ている間だけ 3 秒間隔でポーリング（ホーム表示中は止める）。ドロワーは開いている taskId が `running` の間だけ 2 秒間隔で本文を取り直し、タブ切替・ホーム表示で閉じる
- 本文は末尾 256KB までで、超えたら `truncated`（先頭の壊れた行は捨てる）。ANSI エスケープ（CSI / OSC）は落とし、フッター行は `text` から外して状態バッジに回す
- ポーリングで届いた一覧は `App.jsx` の `keepIfUnchanged()` が内容比較して**同じなら前の参照を保つ**（毎回新しい配列を state に入れると App が再描画され、`ChatView` の memo が崩れて本文がチラつく）。`subagent_tasks` も同じ扱い
