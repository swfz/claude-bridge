# TUI の画面を読む機能（選択肢・/btw・形式のずれ）

## サーバーのモジュール

- `choice-prompt.js` -- 画面テキストから選択肢プロンプトを構造化する純粋関数 `parseChoicePrompt()`
- `choice-keys.js` -- 選択肢操作のキー表現。抽象キー名のホワイトリスト（`assertValidChoiceKeys`）と PTY 用シーケンス変換（`toPtySequence`）、自由入力の整形（`sanitizeChoiceText`）
- `btw-overlay.js` -- `/btw` の回答のオーバーレイを画面テキストから読む純粋関数 `parseBtwOverlay()`、送信が `/btw <質問>` かの `isBtwCommand()`、送った後に画面を読み続けるかの判断 `createBtwWatch()`、閉じて見えても 2 回続くまで閉じたと扱わない `createBtwCloseFilter()`、Escape の連打よけ `createBtwEscapeGuard()`、入力前に閉じる手順 `closeBtwOverlayBeforeInput()`（tmux と PTY で共有。「/btw の回答（重ね表示）」の節）
- `format-drift.js` -- Claude Code の画面・状態ファイルの形式が想定とずれたことの検知と記録（詳細は「形式のずれの検知と通知」の節）。検知器は純粋関数（`checkChoicePrompt` / `checkStatusValues` / `checkChoiceKeyEffect` / `checkVimInsert`）、連続回数の判定は `createMismatchTracker()`、記録は `createDriftReporter()`。index.js は配線だけ

## クライアントのコンポーネント

- `ChoicePrompt.jsx` -- 選択肢プロンプトのカード（入力欄の直上）。選択肢ボタン＝キー送信で、状態は毎回サーバーが読み直した画面から来る（クライアントは選択状態を持たない）
- `BtwOverlay.jsx` -- `/btw` の回答カード（選択肢カードの下・入力欄の直上）。見出しに `/btw` と今の質問、本文は `white-space: pre-wrap` のプレーンテキスト（回答中は「回答中…」）、長い回答だけ「見えている分だけ表示」＋↑ / ↓ のボタン、右に「閉じる (Esc)」。待ちでも送る操作でもないので中立色の枠だけ（黄・ピンクにしない）。ボタンは `btw_overlay_key` を送るだけで、状態は毎回サーバーが読み直した画面から来る（「/btw の回答（重ね表示）」の節）
- `DriftNotice.jsx` -- トップバー右（使用量メーターの左）の「形式のずれ」の通知。`format_drift` の件数があるときだけ `--warning` の `TbAlertTriangle`＋件数を出し、クリックでポップオーバー（検知器名・Claude Code のバージョン・回数・最終検知時刻・画面のサンプルの保存先（クリックでコピー）・個別の閉じる・すべて閉じる。外側クリック・Esc で閉じる）。**件数が無いときも同じ幅（40px）の枠を確保して出し入れで右隣を動かさない**。共有モードでは保存先とタブ名を出さない。整形は `utils/formatDrift.js`（検知器のラベルはサーバーの `DRIFT_CHECK_LABELS` の写しで、テストで一致を確かめる）

### 選択肢プロンプト（AskUserQuestion / ツール許可 / trust 確認）への回答

TUI に出る「番号つきの選択肢」をブラウザから選べるようにする仕組み。入力欄の直上に `ChoicePrompt` のカードを出し、ボタンのクリックを**キー入力として PTY / tmux ペインへ送る**。

- **待ちの検知は `~/.claude/sessions/<pid>.json` の `status:"waiting"` + `waitingFor`**（`"input needed"` = AskUserQuestion 等、`"permission prompt"` = ツール許可）。`claude-session-meta.js` の `readStatusByPid()` が `{status, waitingFor, version, sessionId}` を返し、4 秒間隔の `statusInterval`（`index.js`）が両 manager の `refreshStatuses()` と `pollChoicePrompts()` を回す。`claudePid` が未解決な tmux セッション（`resume_in_tmux` 直後など）は `TmuxSessionManager.refreshStatuses()` が `mapPaneIdsToPids()` で paneId 突合してからバックフィルする（これが無いと該当タブでは選択肢プロンプトが永久に検知されない）
- **選択肢の中身は JSONL から取れない。** AskUserQuestion の `tool_use` が JSONL に書かれるのは**回答が終わったあと**（記録される `timestamp` は生成時刻なので、ファイルを見ると回答前から在ったように見えるが、待っている間はまだ書かれていない）。したがって情報源は画面テキストだけで、`parseChoicePrompt()`（`server/choice-prompt.js`）が構造化する
  - 画面の取得元: tmux は `capturePane()`、内蔵 PTY は `@xterm/headless` で ANSI を再現した `Session.getScreenText()`
  - **readonly セッションは対象外**（PTY が無く、inbox は Stop hook 経由なので選択待ち中は届かない）
- **キー操作は実測（Claude Code v2.1.233）に依存する**
  - 単一選択: **数字キー1つで即確定**（Enter は不要）
  - preview 付きの単一選択（選択肢の右にプレビュー枠が並ぶ左右分割。フッターに `n to add notes`）: **数字キーはカーソル移動だけで確定しない**ので「数字キー → Enter」（v2.1.322 の実測）。パーサは `preview: true` を返し、ラベルから枠線を外す
  - 複数選択（multiSelect）: 数字キーは**トグル**、Enter もカーソル位置のトグル。確定は **Tab → 確認画面の「1. Submit answers」**
  - 自由入力（"Type something"）: **番号キー → テキスト（リテラル） → Enter**。番号キーだけでは確定せず入力欄になる
  - キャンセル: Escape。複数質問は Tab / Shift+Tab でタブ移動
- **画面フォーマットの差**（パーサが吸収している）
  - AskUserQuestion は選択肢の上に `☐ 見出し`（複数選択・複数質問では `←  ☒ 見出し  ✔ Submit  →`）のタブ行が出る。multiSelect は各選択肢が `[ ]` / `[✔]`
  - v2.1.340 以降は見出しが `Ask · 見出し`、v2.1.346 の複数質問は `Ask  見出し1   見出し2   Submit`（2 文字以上の空白区切り。今のタブは色でしか分からないので `canPrev` / `canNext` は false）で、どちらも質問文が `│` ガター付き（`parseAskHeader()`）。v2.1.348 では回答済みの見出しに ` ✔` が付くので、外して `checked: true` にする（それ以外は false）。multiSelect の選択肢の下には `Next` の行が出る（説明として拾わない）
  - 狭いペインでは選択肢の説明が何行にも折り返す（v2.1.348 で 6 行、1. と 2. の間が 7 行）。選択肢群の切れ目は行数（`MAX_OPTION_GAP`）で見ているが、**番号の桁より深く字下げされた行は説明の続きとして数えない**（`optionGap()`。行数だけで見ると選択肢が 1 つしか取れず null になっていた）
  - permission プロンプトのフッターは `Esc to cancel · Tab to amend` で **`Enter to select` 行が無い**。上に diff（`╌` の破線）が出る
  - permission プロンプトはコマンド本文・diff・注記を `│` の左ガター付きで描く（v2.1.259 以降）。質問文から `─`/`━` の罫線までを `detail` として切り出し、`│` ガターを剥がしてカードに出す（`parseChoicePrompt` の `detail`）
  - Tab 後の確認画面（`Ready to submit your answers?`）には**フッター行が一切出ない**。そのため「フッター or `❯` カーソル or タブ行のどれかがある」を検出条件にしている
- WS メッセージ: `get_choice_prompt {sessionId}` / `answer_choice_prompt {sessionId, keys, text}` → `choice_prompt {prompt, waitingFor}` / `choice_prompt_error`。`prompt: null` が「待っていない」の意味
- **画面を読むのは待ち状態のときだけ**（`get_choice_prompt` も `refreshSessionStatus()` してから読む）。入力欄に番号付きリストを書いている最中を選択肢と誤認しないため
- 送信後は `SCREEN_SETTLE_MS` 待って読み直して配る（次の質問・確認画面へ進んでいることがある）。同じ内容は `lastChoicePrompts` で抑止する

### /btw の回答（重ね表示）

`/btw <質問>`（作業を止めずに横から質問する）の回答を、入力欄の上のカード（`BtwOverlay.jsx`）に出す仕組み。tmux と内蔵 PTY のタブだけが対象で、閲覧タブ（PTY が無い）は対象外。

- **実測（Claude Code v2.1.347）**
  - 回答は **JSONL にもファイルにも一切書かれない**。画面の重ね表示にしか出ない
  - オーバーレイは `▔`（U+2594）だけの罫線の下に、過去の `/btw` の質問の履歴（`  /btw …` の行。最後が今の質問）、空行、4 文字字下げの回答本文、空行、フッターの順に描かれる
  - 回答中は本文が `    ✽ Answering…`（記号は回る）、フッターは `tab to browse · x to clear history · esc to close`。回答済みはフッターに `c to copy` と（出ないこともある）`f to fork` が加わる
  - 回答がペインの高さを超えると先頭から見える分だけが描かれ、本文の最終行の右端に `↓`、フッターの先頭に `↑/↓ to scroll · ` が付く。↑ / ↓ でスクロールする（↓ 1 回で 3 行進む）。スクロールしても質問の行は残り、本文の先頭行の右端に `↑` が付く。末尾まで行くと罫線の中に案内が入る（`▔▔…▔ scroll wheel is sending arrow keys · pageup/pagedown to scroll ▔`）
  - ステータスファイル: idle やバックグラウンドのシェル待ち中に出すと `status: waiting`・`waitingFor: "dialog open"`。**busy 中に出すと status は busy のまま**（作業が終わった後に dialog open に変わる）
  - オーバーレイが開いている間、普通の文字の入力は捨てられ、`c` `f` `x` `tab` はホットキーとして効く（f は fork、x は履歴の消去）。Escape で閉じると入力欄に戻る
- **パース**（`parseBtwOverlay(screen)` → null か `{questions, question, answer, answering, scrollable, canCopy, canFork}`）: 最後の `▔` 罫線（`▔` が 3 つ以上続いて始まる行。末尾までスクロールすると案内が入るため）より下だけを読み、**フッター（`esc to close`）が最後の非空行**で、**罫線の直後が 2 文字字下げの `/btw ` 行**のときだけオーバーレイとみなす（会話の本文に `/btw` やフッターの文言が写っているだけで下に入力欄が続く画面を取り違えないため）。本文は 4 文字の字下げと、最終行の右端の `↓`・先頭行の右端の `↑` を外す。字下げの浅い継続行は折り返した質問として直前の質問につなぐ（実機では未確認）。選択肢プロンプトのパーサ（`parseChoicePrompt`）はこの画面を null にする（テストで確認）
- **読むタイミング**（`server/index.js`）
  - 4 秒の `statusInterval` の `pollChoicePrompts()` が、選択肢と同じ 1 回の画面読みでオーバーレイも読む。読むのは `shouldReadBtw()` が真のとき＝`waitingFor === 'dialog open'`、`/btw` を送った後の見張り中、前回開いていた（閉じたことを知るため）
  - **ブリッジ経由で `/btw ` で始まる入力（`input`）を送ったら**、`createBtwWatch()` の見張りを始め、オーバーレイが閉じるか 3 分たつまで `btwInterval` が 1 秒ごとに画面を読む（busy 中は status が変わらないため）。送った直後はまだ描かれていないので、最初の「開いていない」では止めず、一度開いたのを見てから閉じたときに止める
  - 画面を読めなかった回（capture-pane の失敗）は閉じたと扱わない
  - **開いていたものが閉じて見えても 2 回続くまでは閉じたと扱わない**（`createBtwCloseFilter()`）。busy 中は閉じたと扱うと見張りも止まり、ターン終了かタブ切替まで読み直されないので、1 回の読み損ねでカードを消さないため。ブリッジ自身が閉じた直後（`btw_overlay_key`・入力欄の Esc ボタン）はすぐ反映する
- **WS メッセージ**: `btw_overlay {sessionId, overlay}`（overlay が null で閉じた）。同じ内容は配らない（`lastBtwOverlays`）。`get_choice_prompt`（タブ切替・再接続）でも画面を読み、そのクライアントにだけ返す（**配信の記録 `lastBtwOverlays` も見張り `btwWatch` も触らない**。触ると他のクライアントへの配信が重複抑止で止まり、1 回の読み損ねで見張りも止まる）。開いたときは `choice_prompt` より先に、閉じたときは後に送る（`broadcastChoiceAndBtw`）
- **操作**: `btw_overlay_key {sessionId, keys}`（keys は `Escape` / `Up` / `Down` だけ）。既存の `answer_choice_prompt` を使わないのは、あちらが画面を見ずにキーを送るから（カードが古いまま押されると、作業中の claude に Escape＝中断が届き得る）。各セッションの `sendBtwKeys(keys)` が **write と同じ鎖（tmux の `writeChain` / PTY の `_writeChain`）の中で、送る直前に画面を読み、オーバーレイが開いているときだけ送る**（→ `{open, sent}`）。送ったら `SCREEN_SETTLE_MS` 後に読み直して配り、開いていなければカードを消すだけ。入力欄の Esc ボタン（`answer_choice_prompt`）の後も、見張り中・開いていたならオーバーレイを読み直す
- **Escape の連打よけ**: Escape を送った直後は描き直し前の古い画面（オーバーレイがまだ写っている）を読み得るので、そこで 2 回目の Escape を送ると入力欄に戻った claude に届いて中断になり得る。各セッションが `createBtwEscapeGuard()`（1 秒）を 1 つ持ち、入力前の Escape と `sendBtwKeys` で共有する。猶予中は Escape を送らない。カードのボタンも押したらカードが更新されるまで（最大 1.5 秒）無効にする
- **入力前の Escape**: オーバーレイが開いたままブリッジから普通の入力（`write`）が来ると、本文は捨てられ c / f / x / tab はホットキーとして食われる。そこで **write の直列化の中で、送る直前に画面を読んで `parseBtwOverlay` で判定し、開いていれば閉じたのを読み直して確かめてから本文を送る**（ポーリングの結果には頼らない。`submit_review` など `write` を通る経路すべてに効く）。手順は `closeBtwOverlayBeforeInput()`: 最大 3 回「Escape（猶予中なら送らず猶予が明けるまで待つ）→ 300ms 待つ → 読み直す」を繰り返し、閉じたら本文を送る。Escape は猶予をあけて最大 2 回、待ちは約 2 秒まで。**それでも開いている・読み直せない・Escape を送れないなら本文は送らずログに出して捨てる**（開いたままのオーバーレイに本文を入れると c / f / x / tab がホットキーとして効き、f は fork になるため。安全側）
  - tmux: `TmuxSession.write` の鎖の中の `prepareInputInPane()`（`tmux-session.js`。戻り値 `'none'` / `'closed'` / `'stuck'`）が「画面を読む → 閉じる手順 → `ensureInsertMode` → 本文（stuck なら送らない）」の順にする。最後に読んだ画面は vim の判定に使い回す（`ensureInsertMode({screen})`）。選択肢プロンプト待ち（input needed / permission prompt）は読まない。dialog open は `/btw` のときだけ閉じ、閉じた後は vim の判定もする（それ以外のモーダルでは従来どおり何もしない）
  - 内蔵 PTY: `Session.write` は `_writeChain` に並べる Promise を返す。鎖の中で `getScreenText()`（ヘッドレス端末の未処理の書き込みを反映してから読む）で判定し、同じ閉じる手順を通してから本文を送る。確定用の Enter（120ms 後）を送り終えてから次の write に進む
- **クライアント**: App の `btwOverlays`（sessionId → overlay）。カードは `ChoicePrompt` と同じ `.app-main-bottom` の中で入力欄の直上に置く（選択肢カードと同じく本文の高さが縮むだけで、トップバー・入力欄は動かない。E2E で計測）。**オーバーレイが開いている間は、選択肢を読めたときだけ選択肢カードを出す**（idle 中の `/btw` は dialog open になり、選択肢が無いので「読み取れませんでした」のカードが出てしまうため）。`/btw <質問>` の送信は JSONL に残らずチャットに戻ってこないので、自分の発言としてチャットに足さない（`utils/btw.js` の `isBtwText`）
- **限界**
  - 回答は会話に残らない（閉じたら、リロードしたら、ブリッジからは二度と見られない）
  - 長い回答は TUI に見えている分だけ。ブラウザのボタンで ↑ / ↓ を送れば、スクロールした先が次の読み取りでカードに出る（スクロール後・末尾の画面は v2.1.347 で実測済み）
  - ターミナルから直接打った busy 中の `/btw` は、見張りが始まらないので、ターン終了（dialog open）かタブ切替（`get_choice_prompt`）までカードに出ない
  - idle 中の `/btw` は dialog open になるので、サイドバーの黄ドット・ホームの「返事待ち」になる（`/model` などのモーダルと同じ既存の挙動）
  - Markdown は画面に描かれた後の文字なので戻せない（見出し・強調・コードブロックの区別は失われる）。カードはプレーンテキスト
  - Tab で履歴をたどると別の質問の回答に切り替わるが、どれを選んでいるかは色でしか分からない（capture-pane は色を落とす）ので扱わない。見出しの質問は常に履歴の最後のもので、ターミナルで Tab を押した後は本文と食い違い得る
  - c（コピー）・f（fork）・x（履歴の消去）はブラウザから送らない
  - 形式のずれの検知（format-drift）は無い。描き方が変わったらカードが出なくなるだけ
- E2E は `e2e/btw-overlay.spec.js`（WebSocket を差し替えて `btw_overlay` を流す。カードの表示・閉じる／スクロールのキー・dialog open で選択肢カードを出さない・出し入れでトップバーと入力欄が動かない・`/btw` をチャットに足さない）

### 形式のずれの検知と通知

パーサのテストはある時点の Claude Code の出力を写した画面テキストで書かれているので、本体の描き方が変わってもテストは通り続ける（v2.1.340 で AskUserQuestion の質問文が `│` ガター付きになり、カードの質問が空になったのに気づけなかった）。そこで、実際に使っている画面・状態ファイルで「画面とは別の手がかり」と食い違ったときに記録し、トップバーに通知する（`server/format-drift.js` / `DriftNotice.jsx`）。

- **検知器は独立した 2 つ目の手がかりを持つものだけ**（誤検知で通知を無視されるようにしない）
  - `choice_prompt`: ステータスファイルの `waitingFor` × 画面のパース結果。`input needed` でパース null か質問文が空、`permission prompt` でパース null をずれとする（`input needed` は plan の承認・trust 確認でも立ち kind が other なのが正当なので kind は見ない）。`dialog open`（TUI のモーダル）は判定しない（画面は従来どおり読み、番号付きのメニューならカードを出す）。status と描き直しは同期しないので**同じ不一致が 2 回続けて（約 8 秒）**起きたときだけ報告する。**画面を読めなかった（capture-pane の失敗）回は判定せず連続も切らない**（`readChoiceScreen()` が `{ok, screen, prompt}` で「読めなかった」と「読んだがパースできない」を返し分ける）
  - `unknown_status`: ステータスファイルの `status` が idle / busy / waiting / shell 以外、`waitingFor` が input needed / permission prompt / dialog open 以外。食い違いが始まった回に 1 度だけ報告する。**見るのはステータスファイルから読んだ生の値（`refreshStatuses()` / `refreshSessionStatus()` が `session.rawStatus` に持つ。`statusValuesForDrift()`）だけ**で、`session.status` は見ない（ブリッジ自身が tmux 起動・再開の待ち中・失敗に `'starting'` / `'failed'` を入れるため）。claudePid が分からないセッションは判定しない
  - `choice_key`: AskUserQuestion（`kind: 'question'`）の単一選択に数字キー（preview 付きは数字キー → Enter）を送り、`SCREEN_SETTLE_MS` 後に読み直したパース結果が送る前と完全に同じ（#181 の類）。描き直しの遅れを除くため 1 秒待ってもう一度確かめ、その間に読んだ生の status が一度でも待ち以外なら（キーは効いて同じ形の次の待ちに進んだ）ずれにしない。ツールの許可プロンプトは並列のツール呼び出しで同じ内容のものが続くので対象外。複数選択のトグル・自由入力・矢印・Tab・Escape も対象外
  - `vim_insert`: vim の NORMAL から `i` を送った後に `-- INSERT --` が出ない（300ms 待って読み直しても）。`ensureInsertMode({onDrift})` が知らせ、`TmuxSession.write` は `setTmuxDriftHandler()` で index.js の記録係に渡す。本文の送信は止めない。**更新直後の起動では `• updated to X · /changelog` のお知らせが `-- INSERT --` の行を置き換える**（v2.1.356）ので、フッターにこれがある間はずれにしない（`hasUpdateNotice()`）
- 連続回数の記録（`choiceDriftTracker` / `statusDriftTracker`）は、タブを閉じる・切り離す・終了するときに `forgetSessionDrift()` で捨てる
- **記録**（`createDriftReporter({dataDir, onChange})`）: check + Claude Code のバージョン（ステータスファイルの `version`。`readStatusByPid()` が返し、各セッションの `claudeVersion` に持つ。`claude --version` は叩かない）+ signature で重複を除き、回数と最終時刻を更新する。一覧は `<dataDir>/format-drift.json`（tmp + rename、最大 20 件）に残し再起動後も出す。**画面のサンプルは `<dataDir>/format-drift/<id>.txt`（0600、ディレクトリ 0700、最大 20 ファイル）**で、会話の本文を含み得るので通知の文言（message）には画面テキストを入れない。保存済みの一覧を読むときは id をファイル名に使える形（`/^[\w-]{1,64}$/`）か確かめ、合わないものは捨てる。上限でサンプルを消したエントリは `savedPath` を null にする。閉じてもサンプルは消さない（テストの画面テキストの元にするため。**そのまま fixture にせず、会話の本文を伏せてから使う**）
- WS: 接続時と変化時に `format_drift {entries: [{id, check, version, signature, message, savedPath, sessionLabel, firstSeenAt, lastSeenAt, count}]}`、閉じるは `dismiss_format_drift {id?}`（省略で全件）
- **対象外**（独立した手がかりが無く、ずれを機械的に判定できないもの）: JSONL のレコードの形（toolUseResult・turn_duration・task-notification 等）、シェルの `.output` のフッター、statusline の `rate_limits`、サブエージェントの meta.json、スラッシュコマンドの分類。これらが壊れたときは従来どおり表示の異常から気づく
- E2E は `e2e/format-drift.spec.js`（WebSocket を差し替えて `format_drift` を流す。アイコン・ポップオーバー・閉じる・共有モード・出し入れでトップバーが動かないこと）
