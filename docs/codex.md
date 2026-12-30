# Codex の会話の閲覧

Codex（CLI / Desktop）の会話を、ホームの「直近のセッション」に混ぜて出し、閲覧タブで読む。**できるのは閲覧だけ**で、送信・再開・起動・承認への応答は無い。Claude Code のセッションとは `agent: 'codex'` で見分ける（Claude 側は何も付けない）。

## モジュール

- `codex-files.js` -- ログの置き場（`CODEX_DIR`）、会話 ID ごとのファイル集め、`session_meta` の読み取り、続き・フォークの辿り方
- `codex-messages.js` -- レコード → チャットのメッセージ（`parseHistoryLines()` と同じ形）の変換。純粋関数だけ
- `codex-sessions.js` -- 一覧 `listRecentCodexSessions()`、履歴 `loadCodexHistory()`、新着の監視 `CodexWatcher`

## ログの形（codex-cli 0.171〜0.180 で実測、2026-12-31）

- 置き場は `~/.codex/sessions/YYYY/MM/DD/rollout-<日時>-<会話 ID>.jsonl`。**古いものは `.jsonl.zst` に圧縮される**（手元では 354 本中 317 本）。`archived_sessions/` は見ない
- **1 つの会話が複数ファイルに分かれる**ことがある（`rollout-<日時>-<会話 ID>_<別の ID>.jsonl`）。後のファイルの `session_meta.history_base` に `{thread_id, end_ordinal_exclusive}` があり、「どの会話の、どの番号（`ordinal`）の手前まで」を引き継ぐかを示す。**前のファイルの末尾まで使うとは限らない**（末尾 3442 に対して 3433 から始まる例があった＝巻き戻し）。フォークも同じ仕組みで、別の会話の ID を指す
- **`session_meta.source` がオブジェクトのものは人の会話ではない**（`{"subagent":{"other":"guardian"}}` は承認の自動レビュー）。ファイル数の 6 割以上を占めるので一覧から除く。`"exec"` は `codex exec` で、`claude -p` と同じく既定で隠す
- 確定した発言・ツール実行は `event_msg` の `item_completed`。**同じ内容が `response_item` にも書かれるが読まない**（developer の指示や環境情報が混ざるうえ、画像で 1 行が数 MB になる）
- `UserMessage` にも人が打っていないものがある。`<heartbeat>`（自動化の定期実行）など `<` で始まるものは `sender: {kind: 'system'}` にする。Desktop の添付は本文の前に `# Files mentioned by the user:` の一覧が付くので `## My request` より後ろだけを出す
- `token_count` の `input_tokens` はキャッシュ分を**含む**（Claude の usage は含まない）
- 会話の名前は `~/.codex/session_index.jsonl`（追記式。同じ ID は後の行が新しい）。`state_5.sqlite` にもあるが、版の番号が付いた内部の DB なので使わない

## 監視

`CodexWatcher` は `fs.watch` を使わず 1 秒ごとに大きさを見て、5 回に 1 回はファイルを探し直す。続きが別ファイルに書かれたり、同じログが圧縮・展開されたりするため。どこまで配ったかはバイト位置ではなく `ordinal` で覚える（ファイルが入れ替わっても二重に配らない）。

## 見分けの表示

`AgentIcon` が Claude / Codex のロゴを、ホームのカードと行・サイドバーのタブ（折りたたみ時は右下）・トップバーのタイトルの前に出す。「既定値は出さない」の例外で、Claude にも付ける（どちらなのかをひと目で分かるようにするため）。色には意味を割り当てているので、形だけで区別し中立の色にする。

## 送信できないこと

閲覧タブの送信は inbox を Claude Code のフックが読む仕組みなので、Codex の会話には届かない。クライアントは入力欄と Review を出さず、サーバーも `submit_review` を断る（差分ドロワーなどから来ても、届いたように見せない）。

## 既知の限界

- 起動中かどうかは分からないので、ホーム上段のカードには出ない。ターンの途中で 10 分書き込みが無ければ「途中で終了」とみなす
- 編集・コミットの状態を追っていないので、やり残し判定は「途中で終了」以外を出さない。会話の中身の検索・活動グラフ・Analytics・セッション詳細にも入らない
- 活動グラフで期間を選んだときは、その期間に最後に更新されたものだけが出る（Claude 側は「その期間に動いたもの」）
- `session_meta` を持たない 2025 年の旧形式は出さない
