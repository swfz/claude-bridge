# タブの復元・分岐・置き換え

## サーバーのモジュール

- `open-tabs.js` -- 再起動後の復元（詳細は「再起動後の復元」の節）。`<dataDir>/open-tabs.json` の読み書き（tmp + rename）と、保存内容・生きているペインから「繋ぎ直す / 閲覧で開く / 再開待ち」を決める純粋関数 `planRestore()` / `splitPending()` / `updatePaneSnapshot()`
- `fork-parent.js` -- `/branch` の分岐元の ID を JSONL の先頭（最初の `forkedFrom` を持つレコードまで、最大 50 行）から引く `readForkParent()` と、ファイル単位のキャッシュ `createForkParentCache()`（`peek` / `refresh` / `set`）。分岐元を開き直すかの判定 `shouldOpenForkParent()`（`'tmux'` / `'readonly'` / null）と、開き直す本体 `createForkParentOpener(deps)`（tmux で resume・閲覧への倒し・二重起動の抑止。外との出入りは deps で差し替える）、tmux の target からセッション名を取る `tmuxSessionNameOf()` もここ（「/branch・/clear への追従」の節）
- `child-name.js` -- サイドバーの Fork で起こす子セッションの名前の規則 `<親の claudeSessionId 先頭 8 文字>/<子タイトル>`。パース `parseChildName()`・表示名 `displaySessionName()`（`<8文字>/` を剥がす唯一の関数）・入力の整形 `sanitizeChildTitle()`・親の解決 `resolveChildParents()`。依存を持たない（`claude-session-meta.js` 等から読むので循環 import を作らない）（「サイドバーの Fork（親子関係を持たせた新規セッション）」の節）
- `pane-restore.js` -- 再開待ちを tmux で起こす本体 `createPendingResumer(deps)`。落ちる前に同じ tmux window にいたものを同じ window に分割で戻す（グループ化と並べ替えの純粋関数 `windowKeyOf()` / `orderForResume()`、「元の window → 戻した後のペイン」の対応表。「再起動後の復元」の節の「同じ window に分割で戻す」）
- `child-session.js` -- 子セッションを起こす本体 `createChildSessionSpawner(deps)`（親の検証・worktree 名と `claude -w … -n … --session-id …` の組み立て・ペインの分割・失敗の扱い。外との出入りは deps で差し替える）
- `tab-replace.js` -- 同じ claudeSessionId の閲覧タブと tmux タブが並んだら閲覧タブを閉じる（「閲覧タブを tmux タブに置き換える」の節）。`planReadonlyReplacements()`（純粋関数）・`applyReadonlyReplacements()`（閉じる手順）・`createReplacementLog()`（`session_list` の `replacedTabs` に載せる直近の記録）

### 再起動後の復元（open-tabs.json）

ブリッジや PC/WSL を再起動したあとに「開いていたもの」を戻す仕組み。`<dataDir>/open-tabs.json` に次の 3 つを保存する（`server/open-tabs.js`）。

- `tabs`: ブリッジの tmux タブと閲覧タブ。`broadcastSessionList()` のたびに `persistOpenTabs()` が書く（内容が変わったときだけ）。**ブリッジ ID も保存し、復元時は同じ ID で開き直す**（`activeSessionId` や `historyBoundary:<id>` がブリッジ ID に紐づいているため）。内蔵 PTY のタブは従来どおり `sessions.json`（`pastSessions`）が扱うので対象外。claudeSessionId が未解決の tmux タブは突き合わせられないので保存しない
- `panes`: tmux 上で動いている claude のスナップショット。**ブリッジのタブにしていないものも含む**。30 秒ごとに更新し、tmux セッション名・window 名・window 番号と、Claude 側の生の名前（`claudeName`。ステータスファイルの `name` を剥がさずに。子セッションなら `<親8>/<タイトル>`。あるときだけ）を持つ。**tmux セッション名は `target` から取る**（`enrichPanesWithSessionMeta()` が `sessionName` を Claude 側の名前で上書きするため）。PC の終了処理中に消えないよう、tmux が応答しない間は前回のまま保ち、見えなくなったものも 2 回続けて見えなかったときだけ消す
- `pending`: 起動時に動いていなかったもの（再開待ち）。ファイルに残すので、ボタンを押す前にもう一度再起動しても失われない。消えるのは次の場合だけ
  - 再開した（バナーの「まとめて tmux で再開」「再開」）か、破棄した
  - claude が動いていると分かった（起動時の `planRestore` と、再開直前の `splitPending` で見直す）
  - バナー以外の経路で claude を動かした（ホームの「tmux で再開」「tmux ペインに接続」「再開（内蔵）」。`dropPending()`）
  - 閲覧タブを開いただけでは claude は動かないので、再開待ちのまま残す

起動時は `restoreOpenTabs()` が **listen の前に**、生きている claude ペイン（`listClaudeTmuxPanes` + `enrichPanesWithSessionMeta`）と起動中セッション（`listRunningSessions`）を突き合わせる（途中の `session_list` でクライアントのアクティブタブがずれないように）。**突き合わせのキーは claudeSessionId だけ**で、paneId（`%N`）は tmux サーバーを立て直すと振り直されるので使わない。

- ペインが生きている tmux タブは、そのペインに繋ぎ直す
- tmux の外で動いているものは閲覧タブで開く（resume すると claude が 2 本立つため）
- それ以外は再開待ちにする

復元と一括再開は ws に `session_opened` を送らない `openTmuxTab()` / `openReadonlyTab()` を使い、アクティブタブを奪わない。履歴は、クライアントの「未取得なら JSONL から復元」の経路に任せる。

一括再開（`resume_restorable_tabs {claudeSessionIds?}`）は `resumePendingTabs()` が **1 件ずつ直列で**進める。

- 押す直前にも生きているものを見直し、すでに動いているものは resume しない（`splitPending`）
- cwd は `resolveResumeCwd` を通す
- `resumeInTmuxWindow({tmuxSession, windowName})` で、**元の tmux セッション名・window 名に作り直す**。セッションが無ければ `new-session` で作る。tmux セッション名は `/^[\w.-]{1,64}$/` だけを受け付け、合わなければ既定の選び方に戻す
- **`-n` の window 名は tmux のフォーマットとして展開される**（tmux 3.7c で実測。`#(cmd)` はコマンド実行になる）。そのため `escapeTmuxFormat()` で `#` を `##` にしてから `escapeForShell()` を通す
- ブリッジのタブだったものだけ、タブも同じ ID で開き直す。すでに同じ種類のタブがあれば開き直さない。1 件の失敗で残りを止めない
- 生きているかの読み取り（`readLiveClaude()`）は 10 秒で打ち切る。tmux が固まっていると、listen 前の復元で起動が止まるため。起動中セッションは `listRunningSessions({ metaOnly: true })` で読む（カード用のサマリ・やり残し判定は起動直後のキャッシュが空だと全件の JSONL 走査で 10 秒を超える）。**読み取りに失敗したら前回の `tabs` を `unrestoredTabs` に持ち、保存のたびに `mergeUnrestoredTabs()` で足す**（足さないと復元できなかったタブが次の保存で消え、次の起動でも戻らない）
- 同じ tmux window にいたものは同じ window に分割で戻す（次の項）
- 失敗はまとめて 1 回の `home_error` で知らせる
- 同じ claudeSessionId の閲覧タブと tmux タブが両方戻ったら、閲覧タブを閉じる（「閲覧タブを tmux タブに置き換える」の節）

`dismiss_restorable_tabs {claudeSessionIds?}` で破棄する（ID を省くと全件）。サーバーは接続時と変化時に `restorable_tabs {tabs, resuming}` を配り、ホームの `RestorableBanner.jsx` が描く（共有モードではセンシティブ指定のものを出さない）。

接続時には `server_hello {bootId}` も送る。クライアントは再接続で bootId が変わっていたら `messagesBySession` を捨てる。停止中に進んだ分は、JSONL 監視（`attachExisting` は新着だけを流す）では届かないため。

#### 同じ window に分割で戻す（pane-restore.js）

落ちる前に同じ tmux window にいたペインは、再開でも同じ window に分割で戻す。サイドバーの Fork（親のペインを割って子を起こす）で作った親子を、復元後も 1 つの window に並べるのが主目的。手で割っていたペインにも同じく効く。

- **グループのキー**: スナップショット（→ 再開待ち）の `(tmuxSession, windowIndex)`。どちらかが無いものはグループにせず、従来どおり単独で新しい window
- **一括再開**: グループの 1 本目を従来どおり `resumeInTmuxWindow()` で window ごと作る（元の tmux セッション名・window 名）。残りは 1 本目の新しい paneId を `resumeInSplitPane()`（`splitPaneAndLaunch()` に `claude --resume <id>` を渡すだけ。id は `/^[\w-]+$/`、paneId は `validatePaneId()` で検証）で割って起こす。割るたびに `select-layout tiled`。cwd は従来どおり `resolveResumeCwd()`
- **1 本目の選び方**: グループの中に Fork の親子がいれば（名前の規則 `<親8>/…` で、親の 8 文字に前方一致する claudeSessionId がグループ内にちょうど 1 件）、最初の子から親を辿った一番上を 1 本目にする。残りと、親子がいないグループは従来の並び（tmux セッション・window 番号順）。名前はスナップショットの `claudeName`、無ければ JSONL の custom-title（`readSessionTitle()` の `rawCustomTitle`）。グループが 2 件以上のときだけ読む
- **1 件だけの「再開」**: `createPendingResumer()` が「元の `(tmuxSession, windowIndex)` → 戻した後のペイン `{paneId, claudeSessionId, windowName}`」の対応表をメモリに持つ。同じグループの別のペインがこのブリッジの起動中にすでに戻されて生きていれば、そのペインを割る。**生きているかは paneId だけで見ない**（tmux サーバーを立て直すと `%N` は振り直され、無関係な window を割って tiled にしてしまう）。押した直後に読む生きている claude ペイン（`readLiveClaude()`）に同じ paneId があり、claudeSessionId が対応表と同じか、まだ分からない（メタ未書き込み）ときだけ使う。同じ実行の中で作ったペインはそのまま使う。死んでいれば対応表から消し、従来どおり新しい window
- **割れなかったら**（`no space for new pane` 等。ペインを作る前の失敗だけ）: その 1 本は従来どおり新しい window で起こし、ログと、まとめた `home_error`（「同じ window に分割で戻せず、新しい window で再開したセッションがあります」）に入れる。新しく作った window をそのグループの割る先の先頭にする（残りが狭い window にまた挑まないように）。**ペインを作った後の失敗**（起動確認のタイムアウト等）は window に倒さない（倒すと `claude --resume` が 2 本立ち、同じブリッジ ID のタブも二重に開く）。従来どおりタブを `failed` にして errors に積む。1 本目の window が失敗したら対応表に入れず、次の 1 本が window を作る
- 割って戻したペインのスナップショットには 1 本目の window 名を入れる（`splitPaneAndLaunch()` の戻り値は window 名を持たないため。入れないと次に落ちたとき window 名を失う）
- **既知の限界**
  - 元のレイアウトそのもの（ペインの大きさ・並び・上下左右）は戻らない。tiled に並べ直したものになる。ペインが狭いと画面テキストを読む機能（選択肢プロンプト・`/btw`）の読み取りが崩れ得る（Fork と同じ）
  - claude の動いていない（シェルだけの）ペインはスナップショットに無いので戻らない。1 本目を割る先の候補も claude の動いているペインだけなので、先に戻したペインで claude を終了しシェルだけになっていると、そこは割らずに新しい window になる
  - 対応表はメモリだけなので、ブリッジを再起動すると消える（その後の個別再開は新しい window）
  - 対応表に入るのはこの再開（バナーの「まとめて tmux で再開」「再開」）で戻したペインだけ。ホームの「tmux で再開」（`resume_in_tmux`）で戻したペインは入らないので、その後に同じ window のものを個別に再開しても新しい window になる
  - 先に戻したペインで `/clear`・`/branch` をすると claudeSessionId が変わり、対応表と食い違うので、個別再開はそのペインを割らずに新しい window になる
  - 前の世代の再開待ちが残っていると、たまたま同じ `(tmuxSession, windowIndex)` だった別の window のものと同じグループになり得る
  - 名前が規則に合っていても、スナップショットに `claudeName` が無く（この機能より前の記録）JSONL にも custom-title が無い（`-n` が custom-title を書くかは未実測）と、親を 1 本目にできず従来の並びになる。それでも同じ window には戻る

### /branch・/clear への追従

`/branch`（会話をここで分岐）と `/clear` は、同じ claude プロセス（pid 不変）のまま会話の ID を新しい UUID に切り替え、新しい `<projectDir>/<新ID>.jsonl` に書き始める（v2.1.345 の実測）。監視を開始時の JSONL に固定したままだと、以後のメッセージがチャットに出ない。

- **検知**: ステータスファイル（`~/.claude/sessions/<pid>.json`）の `sessionId` も新しい ID に書き換わる。`readStatusByPid()` が `sessionId`（`/^[\w-]+$/` に合わなければ null）を返し、両 manager の `refreshStatuses()` が各セッションの `statusSessionId` に持つ（読めなかった回は前の値のまま）。`statusInterval` の `followSessionSwitches()`（`index.js`）が、tmux / 内蔵 PTY のタブについて `jsonlWatcher.getSessionMeta(id).claudeSessionId` と比べ（`nextWatchedSessionId()`）、食い違えば付け替えて `broadcastSessionList()` する。閲覧タブは claude を持たないので対象外。内蔵 PTY の `Session` は claudeSessionId を持たず `sessions.json` にも残さないので、watcher が唯一の正になる（`killClaudePane` の照合・ホームの突合・`open-tabs.json` も `getSessionMeta` 経由で新しい ID を見る）。古い ID のペインのスナップショットは消す（再起動時に古い ID が再開待ちに入らないように）
- **付け替え**（`JsonlWatcher.switchSession(bridgeId, newId, {onForked})`）: 置き場は今の targetFile と同じディレクトリ（cwd から作り直すと worktree でずれる）。新しいファイルは**先頭から読み、`forkedFrom` を持つレコードは配らない**（`/branch` は元の会話の全レコードを同じ uuid のまま `forkedFrom: {sessionId, messageUuid}` 付きで先頭に複製する。行数で飛ばすと検知までの最大 4 秒に書かれた行を落とし、全部配ると会話が二重になる）。除外は watcher の配信だけで、`parseHistoryLines()` は捨てない（リロード後は新しい JSONL から全履歴を読むのが正しい）。ファイルがまだ無ければポーリングで待つ。`/clear` の新しい JSONL は空で複製行も無い
- **分岐の 1 行**: `system` の `local_command` で `commandRun.command === 'branch'` のもの（stdout の `/resume <元のID>` から元の ID を拾う）を `branchMessage()` が `role: 'branch'`（`fromSessionId`）にし、watcher と `parseHistoryLines()` の両方で流す。チャットは recap と同じ薄い 1 行で「分岐 元のセッション <ID 先頭 8 文字>」（`SessionIdCopy` でコピーできる）。ブラウザから元へ戻る手段は無い（`/resume` はモーダル）ので、`claude -r <id>` で戻れる旨は title に回す。他のコマンドの local_command（`/clear` 含む）は出さない
- **ピンの複製**: 付け替え先で複製行（`forkedFrom.sessionId` が元の ID）を最初に読んだとき（＝分岐。`/clear` では起きない）、`storage.copyPinsForBranch(元, 新)` が元のピンを新しい ID の `pins-<新ID>.json` に写し（新しい側に既にピンがあれば触らない。元は残す）、`pins_update` をそのタブ向けに配る。uuid がそのまま複製されるのでピンは会話の位置に解決できる。レビュー下書きは写さない（元の ID に残る）
- **分岐元を tmux で再開する**: 付け替え先で複製行を最初に読んだとき（onForked）、`openForkParentTab()`（`index.js`）が `fork-parent.js` の `createForkParentOpener()` で分岐元 A を開き直す。**既定は tmux の新しい window で `claude --resume A` を起こして tmux タブにする**（`resumeInTmuxWindow()` ＋ `openTmuxTab()`。`session_opened` は送らずアクティブタブを奪わない。window ができた時点で `status: 'starting'` のタブを開き、pid は `statusInterval` がバックフィルする）
  - 開く条件は `shouldOpenForkParent()`: 複製行の `forkedFrom.sessionId` が付け替え前の ID と同じ（`/clear` には複製行が無いので開かない）で、同じ claudeSessionId のタブ（種類を問わない）がまだ無いとき。**A がどこかで起動中（`listRunningSessions({metaOnly: true})` に sessionId がある）なら resume せず閲覧タブ**（claude を 2 本立てない）。起動中一覧を読めなかったときも閲覧タブ
  - 二重起動の抑止: opener が A ごとに処理中を覚え、終わる（tmux なら window ができてタブが立つ）まで同じ A への open を捨てる。待ち（起動中一覧・cwd の解決）の後にもタブの有無を見直す。手動の `resume_in_tmux` も処理中の A は `home_error` で断る（`isOpening()`）
  - tmux セッション: 分岐先 B が tmux タブならそのペインの tmux セッション（`target` のセッション名。`tmuxSessionNameOf()` で `/^[\w.-]{1,64}$/` に合うものだけ）、それ以外は既定の選び方。window 名とタブ名は B のタブ名（分岐直前の会話のタイトル。以後は定期更新）
  - cwd: A の JSONL に書かれた cwd（`readSessionSummary()`。`claude --resume` は cwd から作った置き場で会話を探すので、置き場と食い違う B の cwd より確か）、読めなければ B の cwd を、`resolveResumeCwd()` に通して使う。監視の置き場（projectDir）は B の JSONL と同じディレクトリを `openTmuxTab({projectDir})` に渡す（worktree で cwd から作るとずれるため）
  - 失敗: window を作る前（tmux が無い・cwd を解決できない等）なら閲覧タブで開き直す（従来の動き）。window を作った後なら tmux タブを `failed`（赤ドット）にして閲覧タブは開かない（`resume_in_tmux` と同じ作法）。どちらもログに残し、一括再開と同じく `home_error` を配る
  - 再開できたら `paneSnapshot` に入れる（再起動後の復元で tmux タブとして繋ぎ直す）。閲覧タブで開いたものは `open-tabs.json` に保存され、再起動後も閲覧タブとして戻る（`planRestore()` は閲覧タブを再開待ちに回さない）
  - E2E の fixture サーバーは `CLAUDE_BRIDGE_FORK_PARENT_RESUME=0`（`playwright.config.js`）で tmux を触らず閲覧タブに倒す
- **親子関係（`forkedFromSessionId`）**: 別ファイルには保存せず、各タブの JSONL の先頭から引く（`fork-parent.js`）。`allSessions()` は同期なので、キャッシュ（`forkParents.peek(file)`）にある値だけを `session_list` の各タブに `forkedFromSessionId` として載せ、無ければ `refresh(file)` を非同期で走らせて、新しく分かったら `broadcastSessionList()` し直す。一度見つかった親は不変なので永続に覚え、最初の会話レコード（user / assistant）が `forkedFrom` を持たなければ分岐でないと確定、会話レコードがまだ無ければ mtime と大きさが変わったときだけ読み直す。onForked の経路では分岐先のファイルの親を `set()` で先に入れ、読み直しを待たずに同じ配信で入れ子にする
- **サイドバーの入れ子**: `utils/tabGroups.js` の `nestForkedTabs()` が、グループ内で分岐先を分岐元の直後に並べ、深さ（最大 `MAX_FORK_DEPTH`＝2。それより深いものは 2 段目）を返す。`buildTabGroups()` が各グループに当てて `forkDepth`（Map）を持たせるので、`orderedSessions`（`flattenTabGroups`）と `Alt+数字` のタブ移動も同じ順になる。**親は「同じグループの今開いているタブ」から claudeSessionId で探す**（同じ claudeSessionId のタブが 2 つあれば tmux > 内蔵 PTY > 閲覧の順で claude を動かしている方、同じ種類なら先に並ぶ方。`parentRank()`）ので、親のタブを閉じると子は普通のタブに、孫は一段繰り上がる。別のグループの親は見ない（入れ子にしない）。並びは `applyTabOrder()` の後に当てるので、親を D&D で動かすと子もついて動く（子を同じグループ内で動かしても親の直下に戻る）。共有モードで隠したタブは `shownTabGroups()` が除いてから入れ子を作り直す。見た目は`docs/sidebar-topbar.md` の「SessionTabs.jsx」の項
- **キーの引き継ぎ（クライアント）**: App の `session_list` 受信で、タブごとの前回の claudeSessionId と比べ（`utils/sessionSwitch.js` の `detectSessionSwitches()`。null をまたぐ変化は数えない）、A→B なら Star とセンシティブ指定を B にも付ける（`carryMark()`。A は残す。分岐先は元の履歴を丸ごと持つので、共有モードで漏らさないため）。effect ではなく受信ハンドラで `setSessions` と同じバッチにする（共有モードで B が未指定のまま 1 フレーム描かれないように）。差分の未送信の指摘・確認済みは `migrateSession` / `migrateReviewed` で B へ移す。**タブの並び（`sidebarTabOrder`）・グループの割り当て（`sidebarTabGroups.assign`）の A のキーは置き換えない**（分岐元 A を開き直したタブが使うため）。**A に手動グループの割り当てがあれば B にも同じ割り当てを足す**（`carryGroupAssign()`。B を A の直下に入れ子にするため。`/clear` の付け替えでも足す＝同じタブがグループから外れないように）。並びは足さない（入れ子で A の直下に来るので不要）
- **ブラウザを閉じていた間の分岐**: 上の比較はメモリ上の前回値なので取りこぼす。`pendingForkInheritances()` が `forkedFromSessionId` を持つタブのうち引き継ぎ済みでない子を親から先に返し（A→B→C を続けて分岐したとき B より先に C を当てると取りこぼすため）、同じく Star・センシティブ指定・グループの割り当てを引き継ぐ。**子ごとに一度だけ**で、済んだ子の ID は localStorage `sidebarForkInherited`（最大 500 件、古いものから捨てる）に覚える（人が子から外した印を毎回付け直さないため）。付け替え（`detectSessionSwitches`）で引き継いだ子も済みに入れる
- **既知の限界**: `/clear` 後も、リロードするまで古い会話がチャットに残る。検知した時点で分岐先の JSONL がまだ無いと onForked が遅れて呼ばれ、その間 B は並びの末尾に出てから A の直下へ移る。ページを読み込んだ直後は `forkedFromSessionId` が届くまで（サーバーの読み取り待ち）分岐先が親の印なしで描かれ得る。グループの割り当てがブリッジ ID をキーに付いていた（claudeSessionId 未解決のうちに D&D した）場合は、A のタブが自動グループへ行くので入れ子にならない。分岐元を tmux で再開するときは window ができるまで（数百 ms〜数秒）A のタブが無く、その間 B は普通のタブとして出る。B のタブが開いていない 2 段の分岐（A→B→C で C だけ開いている）は親が見えないので印を引き継げない

### サイドバーの Fork（親子関係を持たせた新規セッション）

tmux タブの行の Fork ボタン（`TbGitFork`）から、**会話を引き継がない新規セッション**を親のペインを割って起こし、サイドバーでは `/branch` の子と同じく親の直下に入れ子で出す。親子は Claude 側のセッション名の規則 `<親の claudeSessionId 先頭 8 文字>/<子タイトル>` だけで表し、別ファイルには保存しない（`/branch` の `forkedFrom` は会話を複製したときにしか付かず、`claude --resume <id> --fork-session` の JSONL にも付かないため。v2.1.353 で実測）。

- **起動の流れ**: クライアントは `spawn_child_session {sessionId: 親のブリッジタブ ID, title}` を送る。サーバー（`child-session.js`）は次の順に進める
  - 親は `tmuxSessionManager` のタブに限り、paneId（`%<数字>`）・claudeSessionId（`jsonlWatcher.getSessionMeta()`。先頭 8 文字が 16 進）・cwd はクライアントの値ではなくサーバー側の値を使う
  - タイトルは改行・タブを空白に潰し、前後の空白を除き 100 文字で切る（`sanitizeChildTitle()`）。空なら断る
  - cwd は `resolveResumeCwd()` で存在を確かめ（親の worktree が消えていれば元リポジトリ）、`-w` を使うので `isGitRepo()` で git 管理下かを確かめる
  - worktree 名はサーバーで作る（`fork-<親8>-<base36 の時刻>`。`/^[\w.-]+$/` と `WORKTREE_NAME_RE` で検証）。UUID を作って `--session-id` に渡し、`claude '-w' '<worktree>' '-n' '<親8>/<タイトル>' '--session-id' '<uuid>'` を `tmuxCommand()`（各値を `escapeForShell()`）で組む
  - `tmux-session.js` の `splitPaneAndLaunch()` が `tmux split-window -d -P -F '#{pane_id}\t<target>' -t <親paneId> -c <cwd>` でペインを割り、**割るたびに `select-layout -t <親paneId> tiled`** で親の window を並べ直す（同じペインを `-h` で割り続けると幅が半分ずつになり、5 回で 3 桁幅になるため）。新しい window は作らない。コマンドは `launchInTmuxWindow()` と同じく `sendCommandWhenShellReady()` でシェルに打つ（`split-window <cmd>` だと対話シェルの rc を通らず、mise / nvm 経由の PATH で `claude` が見つからないことがあるため）
  - ペインができた時点で `openTmuxTab()` で `status: 'starting'`・`userNamed: true`（ai-title で上書きしない）の tmux タブを開く。**`session_opened` は送らずアクティブタブは親のまま**（続けて何本も作れるように）。claudeSessionId は UUID を最初から渡す
  - `-w` の claude は worktree へ移るので、`waitForSessionCwdById(uuid, {worktreeName})` でステータスファイルの cwd が `/.claude/worktrees/<その名前>` になるまで待ち（親が worktree の中にいると起動直後の cwd も `/.claude/worktrees/` を含むので、名前まで見る）、`rewatchFromStart()`（新規作成の tmux と共用）で監視をその cwd から作った置き場に `fromStart` で張り直す。**JSONL は最初の送信まで作られない**ので、それまで監視は空振りのまま待つ
  - 失敗: 起こす前の検証・ペインを割れない（tmux が無い・狭すぎる）は `error`（アクティブなチャット＝親）と `home_error` で知らせる。ペインを作った後の失敗と、30 秒待っても worktree に移らない（trust していないディレクトリで `-w` が即終了した等。ペインにはシェルとエラーが残る）はタブを `failed`（赤ドット）にして同じく知らせる（`resume_in_tmux` と同じ作法）
- **名前の取得元**: tmux / 内蔵 PTY のタブは、ステータスファイルの `name`（`readStatusByPid()` が剥がさずに返し、`refreshStatuses()` が各セッションの `claudeName` に持つ。起動直後から読める。変わったら `changed` に数える）。閲覧タブなど無いときは JSONL の custom-title（`readSessionTitle()` の `rawCustomTitle` を `refreshTabTitles()` が `jsonlClaudeName` に持つ）。起こした直後は pid が分かるまでステータスファイルを読めないので、タブを開くときに生の名前を `claudeName` に入れておく。**開いた直後のタブ**（再起動で復元した子・閲覧タブを置き換えた直後の tmux タブ）は定期更新（4 秒 / 10 秒）までどちらも持たないので、`openTmuxTab()` / `openReadonlyTab()` の後に `seedJsonlClaudeName()` が JSONL の custom-title を一度だけ読んで入れ（入ったら `broadcastSessionList()`）、`resolveChildParents()` は自分の名前が無いタブに同じ claudeSessionId の別のタブの名前を使う（無いと数秒だけ親の直下から外れて行が飛ぶ）
- **親の解決**（`resolveChildParents()`）: `allSessions()` の最後で、名前が規則に合うタブの 8 文字を、今開いているタブの claudeSessionId（同じ ID のタブが 2 つあっても 1 件と数える。自分は除く）から前方一致で探し、**ちょうど 1 件**のときだけ `childOfSessionId`（完全な ID）を付ける。0 件・複数件なら付けない。`forkedFromSessionId`（本物の `/branch`）を持つタブには付けない。**`fork-parent.js` の永続キャッシュには混ぜない**（あちらは「親は不変」が前提だが、名前は `/rename` で変わる）
- **表示名**: `displaySessionName()` で `<8文字>/` を剥がす。Claude 側の名前は変えない（変えると規則が消える）。呼ぶのは名前が入ってくる読み口だけで、タブ名（`readSessionTitle()` の customTitle）・ホームのカードとタイトル（`readSessionSummary()`・`normalizeRunningSession()` の name）・Analytics（custom-title）・tmux ペインの `sessionName`（`enrichPanesWithSessionMeta()`）がそろって子タイトルになる。`enrichPanesWithSessionMeta()` は剥がす前の名前も `claudeName` に返す（再起動後の復元で親を 1 本目にするためにスナップショットへ残す。`tmux_panes` でクライアントにも届くが、新規作成ダイアログは `sessionName` だけを表示する）。ai-title と先頭の指示には当てない（人の発言が偶然規則に合うと化けるため）。Analytics の永続キャッシュ（`CACHE_VERSION`）は上げていないので、この変更より前に集計済みの規則どおりの名前は ID 付きのまま残る
- **クライアント**: `nestForkedTabs()` は親を `forkedFromSessionId || childOfSessionId` で引く。**Star・センシティブ指定は引き継がない**（`carryMark` は「分岐先は元の履歴を丸ごと持つ」ための処理で、会話を持たない新規セッションには当てはまらないため。そのためフィールドを `forkedFromSessionId` と分けている）。入れ子にするため**グループの割り当てだけ**を `pendingChildInheritances()`（`pendingForkInheritances(…, 'childOfSessionId')`）＋ `carryGroupAssign()` で引き継ぐ（済みの記録は `sidebarForkInherited` を共用）。タブ名の title は「Fork の子セッション（親: …。会話は引き継いでいません）」
- E2E は `e2e/child-session.spec.js`（WS を差し替え。入れ子と ID を出さないこと・tmux タブにだけボタン・ボタンと入力欄の出し入れで行の top / height / left が変わらないこと・Enter で送る / Esc で取消）。サーバーの剥がしと解決は Vitest（`test/child-session.test.js` / `test/child-session-tmux.test.js`）で見る。実際の起動（tmux）は E2E ではしない
- **既知の限界**
  - 会話は引き継がない（新規セッション）
  - worktree は**親の今の HEAD から** `worktree-<名前>` ブランチで作られ、親の未コミットの変更は持ち込まれない。親が worktree の中にいても、作られるのは `<元のリポジトリ>/.claude/worktrees/<名前>`
  - `/rename` で規則から外れる名前に変えると親子が外れる（逆に規則どおりに付ければ、Fork を使わずに `claude -n '<親8>/<タイトル>'` で起こしたセッションも入れ子になる）
  - 親のタブを閉じる・別のグループに移すと入れ子が外れる（`/branch` の子と同じ）。親の 8 文字が他のタブと重なると親が決まらず入れ子にならない
  - `select-layout tiled` で親の window 全体のレイアウトが変わる（人が組んだ分割も並べ直される）。ペインが狭いと Claude の画面が折り返し、画面テキストを読む機能（選択肢プロンプト・`/btw`）の読み取りが崩れ得る
  - trust していないディレクトリでは `-w` が「accept the trust dialog, then retry with --worktree」で即終了する。ペインにシェルが残り、タブは 30 秒後に failed になる
  - 起こしてから pid が分かるまでの数秒は状態ドットが「起動中」のまま
  - 規則は 16 進 8 文字なので、`20261219/振り返り` のような 8 桁の数字で始まる名前も規則に合い、親が見つからなくても表示では `20261219/` が剥がれる
  - 閲覧タブの子は、名前を JSONL の custom-title からしか読めないので、`-n` の名前が JSONL に書かれるまで（最初の送信まで JSONL が無い）入れ子にならない（`-n` が custom-title を書くかは未実測）
  - 再起動後の復元では、同じ window にいた親子は同じ window に分割で戻る（親が 1 本目。「再起動後の復元」の「同じ window に分割で戻す」）。ただし元の並びではなく tiled になる
  - 実測した `split-window … <cmd>` と違い、コマンドなしで割ってからシェルに打つので、claude が即終了してもペインは閉じずにシェルとエラーが残る

### 閲覧タブを tmux タブに置き換える

ある claudeSessionId X の閲覧タブが開いている状態で X が tmux タブとして開かれたら（入力欄の「未接続 · tmux で再開」、ホームの「tmux で再開」「tmux ペインに接続」、分岐元の自動再開、一括再開、再起動後の復元）、X の閲覧タブを閉じる。

- **経路ごとではなく 1 か所で見る**: `broadcastSessionList()` が配る直前に `replaceShadowedReadonlyTabs()`（`tab-replace.js` の `planReadonlyReplacements()`）で、claudeSessionId の分かっている tmux タブと同じ ID の閲覧タブを探し、`close_readonly_session` と同じ手順（監視を止めて `readonlySessionManager.remove`）で閉じる。tmux タブを作る経路はどれも最後に `broadcastSessionList()` を呼ぶ。起動時の復元は listen 前なので `restoreOpenTabs()` の finally でも呼ぶ。`resume_in_tmux` は claudeSessionId を window ができた時点で渡すので、起動中（`starting`）のうちに置き換わり、2 つ並ぶのは置き換えの配信までの間だけ。新規作成の tmux タブ（claudeSessionId が後から決まる）は対象外
- 閲覧タブで人が付けた名前（`userNamed`）は、tmux タブが人の名前を持っていなければ引き継ぐ
- **クライアントへの知らせ**: `session_list` に `replacedTabs: [{from: 閉じた閲覧タブ, to: tmux タブ}]` を載せる（`createReplacementLog()` が直近 50 件を持ち、置き換え先が今もあるものだけ配る。接続時の `session_list` にも載せるので、接続し直したクライアントも追える）。App の `session_list` 受信が `utils/tabReplace.js` の純粋関数で後始末する:
  - 見ていた（アクティブだった）閲覧タブなら tmux タブをアクティブにする（`replacedActiveId()`。末尾の「active が死んでいたら最新へ寄せる」fallback に負けないよう ref も先に移す）。見ていなければ変えない
  - **入力欄の書きかけと添付を移す**: InputBar の書きかけ・添付はブリッジ ID（`draftKey`）がキーなので、後始末とアクティブの移動（入力欄の key での作り直し）より前に `utils/inputDrafts.js` の `migrateDraft(from, to)` で tmux タブへ移す。移し先に本文があれば上書きせず、添付は移し先の後ろに足す（サムネイルの object URL は revoke しない）。移す前に始めたアップロードの完了は、古いキーから新しいキーへ辿って書く
  - 閉じた閲覧タブの `messagesBySession` と `historyBoundary:<id>` を捨てる（`replacedTabIds()`）。tmux タブの履歴は「未取得なら JSONL から復元」の経路で読む
  - **同じ位置に出す**: 並び（`sidebarTabOrder`）・グループの割り当て・入れ子は claudeSessionId がキーなので、閲覧タブのキーが並びにあれば tmux タブも同じ位置に出る。並びに無い（D&D したことが無い）とサーバーの順（tmux タブが閲覧タブより前）で別の位置に動くので、`orderForReplacement()` が置き換える直前の並びを保存する
- ピン・レビュー下書き・Star・センシティブ指定・差分の指摘は claudeSessionId（sessionKey）キーなのでそのまま引き継がれる
- E2E は `e2e/tab-replace.spec.js`（並びの有無で同じ位置に出る・分岐先の入れ子・他の行の top / height / left が変わらない・アクティブの移り方・書きかけの本文が残る）
- **限界**: 内蔵 PTY（`resume_session`）で開いた場合は置き換えない（指示が tmux だけのため。2 つ並ぶ）。tmux 側の resume が window を作った後に失敗しても閲覧タブは戻さない（failed の tmux タブが会話を表示し続ける）。tmux タブのディレクトリ（cwd）が閲覧タブと違う（worktree が消えて元リポジトリで再開した等）と、自動グループが変わり別のグループに出る
