# Analytics 画面と週間カレンダー

## サーバーのモジュール

- `analytics.js` -- Analytics 画面の集計 `getAnalytics()`（「Analytics 画面」の節）。ファイル単位のキャッシュは `<dataDir>/analytics.json`（0600）で、`activity-heatmap.json` とは分ける（あちらの版を上げると全ファイルの再走査になるため。こちらも全ファイルを読む）
- `approvals.js` -- 承認だけの短い返事の判定と種類分け（`approvalKindOf()` / `askKindOf()`。「Analytics 画面」の節）

## クライアントのコンポーネント

- `AnalyticsView.jsx` -- Analytics 画面（「Analytics 画面」の節）。整形は `utils/analytics.js`、セッションの開き方は `utils/openSession.js`（ホームと共用）
- `CalendarView.jsx` -- Analytics 画面の週間カレンダー。縦軸 0〜24 時 × 横軸 月〜日の週間カレンダーに、セッションの活動区間を帯で並べる。データは草とは別の `activity_calendar`（10 分枠の集計）で、**表示する週は `AnalyticsView` が期間から決め**（期間の最後の週。保存しない）、週が変わるたびに `onRequestCalendar` で取りに行く。組み立ては `utils/calendar.js` の純粋関数: `buildRuns()` が枠を帯に束ね（**活動の無い枠が 2 つ＝20 分以上続いたら切る**。止まっていた区間を空白として見せるため）、`buildCalendarDays()` が 0:00 で日ごとに切り、`assignLanes()` が重なる帯を横に並べる（貪欲法で、重なり合う塊ごとにレーン数を揃えて幅を等分＝並行作業が見える）。**帯の色はサイドバーのディレクトリ色と同じ**（`AnalyticsView` から `dirColorOf(cwd)` を受け取り、`buildCalendarDays({colorOf})` / `buildLegend(sessions, colorOf)` が帯と凡例に付ける。以前の「その週のセッション数の順に `--cal-N` を配る」方式は、同じリポジトリがサイドバー・ホームのカードと別の色になるのでやめた）。サイドバーにグループの無いプロジェクトは null で、帯は CSS 既定の中立色（`.cal-seg` の `--seg-color: var(--text-secondary)`）、凡例は枠だけの点（`.cal-swatch.dir.none`）。凡例はプロジェクト（cwd の `parseCwd().project`）ごとのセッション数の多い順。**日付見出しの下に日ごとの AI 稼働時間**（`dailyBusyMs()` が slots の 6 列目をローカル日付で足す。帯と同じ母集団＝共有モードで外したセッションは含まない。整形は `formatBusy()`＝`3h 12m` / `45m` / `<1m` / 0 は `—`）を薄い等幅数字で、ツールバーに週合計（`AI 稼働 …`）を出す。同じ行に人の許可回数（`dailyApprovals()`、`· 許可 N`。0 なら出さない。title は `APPROVALS_TITLE`）も並べる。説明は `BUSY_TITLE` の title。未取得の間も同じ高さの行を確保する（`.cal-day-busy` は高さ固定）。`buildRuns()` は発言・応答が 0 の枠（稼働だけの枠）を帯に含めない。帯の左端は 10 分枠ごとの発言数の濃淡（`densityLevel()`。サーバーの `prompts`（分単位の指示時刻）は点表示を試して戻したため今は使っていない）。**24 時間分の枠 `.cal-scroll` は `max-height: min(620px, 65vh)` で縦スクロール**。**帯のクリックはセッション詳細（`SessionDetailDrawer`）を開く**（「この時間に何をしていたか」を先に見せ、パネルの「開く」でカードと同じく「開いているタブ → tmux ペイン → 閲覧」の順に開く。`utils/openSession.js`）。共有モードではセンシティブ指定のセッションを帯から外す（タイトル・パスがツールチップに出るため）。**色分けは「プロジェクト」と「調査 / 実装」を切り替えられる**（localStorage `homeCalendarColor`）。「調査 / 実装」は 10 分枠ごとに `phaseOf()` で、調査系（Read/Grep/Glob/WebFetch/WebSearch）と編集系（Edit/MultiEdit/Write/NotebookEdit）のツール数を比べて塗る（同数なら実装、どちらも 0 なら対話）。このときは帯のプロジェクト色（インラインの `--seg-color`）を外して中立色にし、凡例は週の中の種類別の時間（`phaseTotals()`。0:00 で切った帯の枠は日ごとに分かれているので二重に数えない）

### Analytics 画面

サイドバーの「Analytics」（Home の下）で開く、稼働の振り返りの画面。主役は消費ではなく「1 回の指示で Claude がどれだけ走れたか」で、長く任せられているかを週ごとに見る。`showHome` の間に出す画面を `homePage`（localStorage。`home` / `analytics`）で切り替える。

- **期間は一番上のフォームで選ぶ**（`PeriodForm`。「今週 / 4 週 / 12 週 / 全期間」、開始日・終了日、同じ長さだけずらす ◀ ▶。開始と終了が逆転したらもう一方も同じ日に動かす。ヒートマップのマスのクリックでもその週になる。保存しない）。使い方の絞り込みと同じ行（`.analytics-slice`）に置き、スクロールしても上端に残す。数字・内訳・長く走れた指示がその期間に揃う。期間は `{from, to}`（ローカル日付で両端を含む。全期間は `from: null`）。**ヒートマップは今週までの 12 週で固定**し、期間に重なる週は見出しを太字に、1 週だけならマスも枠で囲む。**カレンダーは 1 週間ずつなので期間の最後の週を出す**（週はツールバーに書く）。畳める（localStorage `analyticsCalendarOpen`）。上から 12 週のヒートマップ（指標 × 週。15 分以上の指示・AI 稼働・PR・トークン・承認だけの返事。単位が違うので濃さは行ごとに最大の週を基準にした 5 段階で、マスに値を書く。今週は「途中」と添える。色は指標ごとにデザインシステム「shell」の系列色（`--series-1`〜`5`＝ピンク・青・琥珀・青緑・紫。隣り合う色は色覚の検証済みなので順番を変えない）を割り当て、その濃淡で量を示す。`.analytics-view` の中だけの色で、内訳の棒は series-1 のピンク。プロジェクト別の AI 稼働だけは下の内訳で塗り分ける）、期間の数字（直前の同じ長さの期間を添える）、週間カレンダー、プロジェクト別の AI 稼働・連続稼働の分布・モデル別のトークン・承認だけの返事・スキルの利用、15 分以上走れた指示の一覧（クリックでセッション詳細）
- **データ源は 2 つ**: `activity_calendar`（カレンダー）と `get_analytics` → `analytics {from: 一番古い記録の日付, sessions: [{sessionId, projectDir, cwd, headless, days: {<日付>: {stretches, commits, prs, activeMs, subagentMs, advisorMs, models, approvals, skills}}}], longTurns, generatedAt}`（`server/analytics.js`）。稼働とトークンの日ごとの合計はホームの活動パネル（`activity_heatmap`）と一致する。残っている JSONL を全部読むので初回だけ数十秒かかる（実測 5,000 ファイル弱・4.7GB で約 50 秒、2 回目以降は 1 秒未満）
- **プロジェクト別の AI 稼働の内訳**: 棒をメイン（series-1）・サブエージェント（series-2）・advisor（series-3）に塗り分け、見出しの下の凡例に期間の合計を出す。ディレクトリ色は名前の前の点で示す。`subagentMs` と `advisorMs` は `activeMs` の内数で重なりは無く、メインは残り（分け方は [ai-active-time.md](ai-active-time.md) の 3.8）
- 長く走れた指示は、期間が 1 週間までなら新しい順、それより長ければ長い順。プロジェクトとスキルは全件を出し、枠の高さを固定して中をスクロールさせる（件数で下を動かさない）
- 帯・長く走れた指示から開いたセッション詳細は、**その時刻の指示に色を付けてそこまでスクロールする**（`target` の `startMs` / `endMs`。`utils/sessionTurns.js` の `targetTurnIndexes()`。帯の間に指示が無ければ直前の指示）
- **使い方の絞り込み**（見出しの下の 1 行。起動のしかた「すべて / 対話 / claude -p」とプロジェクト。保存しない）はこの画面の全部の表示に効く。サーバーはセッション × 日の内訳を返し、足し合わせ・中央値・分布は `utils/analytics.js` の `summarizePeriod()` が画面側で計算する（条件を変えても取り直さない）
  - 「すべて」では指示の数・連続稼働・長く走れた指示に `claude -p` を混ぜない（人が間に入らないため）。「claude -p」を選んだときだけその分を数える
  - `claude -p` かどうかは `entrypoint` が `sdk` で始まるかで、カレンダーのセッションにも `headless` を付ける。プロジェクトは `projectOf()`（worktree は元のリポジトリ）
  - 共有モードでは、センシティブ指定のセッションしか無いプロジェクトを選択肢に出さない（選択中なら「すべて」に戻る）
- **承認だけの返事**（`server/approvals.js`）: 「ok」「merge ok」のような 10 文字以内の承認。最初にどこまで任せるかを伝えれば減らせるものを見つけるために出す。「サーバ起動して」のような短い指示・質問・否定や報告（「マージしないで」「マージした」）は数えない。種類（マージ / コミット・PR / 着手・続行）は直前の応答の末尾 160 文字からの推定。返すまでの時間は、Claude が応答を終えて待っていたものだけ持つ。数える範囲は連続稼働と同じ（「すべて」では対話だけ）
- **スキルの利用**: 自分で打った分（`<command-name>` の直後に SKILL.md が展開されたもの。組み込みコマンドは展開されないので入らない）と、Claude が `Skill` ツールで呼んだ分（サブエージェントも含む）を分けて持つ。「すべて」では `claude -p` の分も含む。共有モードではセンシティブ指定のセッションの分を除く
- **連続稼働時間の数え方**（`accumulateRecord()`）: 指示の区切りは `turnPrompt()`。レコードの間隔を足していき、次の指示で確定する
  - 質問（AskUserQuestion / ExitPlanMode）への回答と、人が許可・拒否したツール（`permissionDecision.source` が `user` で始まる）の間隔は足さない
  - 1 つの間隔は 10 分まで（スリープや、判定の記録の無い 2026-10-07 以前の許可待ちで膨らませないため）。前景のサブエージェントを待っている間は上限をかけない
  - ターンの終了（`turn_duration` か、応答の `stop_reason: "end_turn"`。前者が書かれないターンがある）の後は、サブエージェントの報告で起きたときだけ間隔を足す。シェルの終了・スケジュールで起きた分は足さない
  - 応答の無かった指示と `/branch` の複製は数えない。`claude -p` の扱いは上の「使い方の絞り込み」
- 成果は、成功した `git commit` の数と `pr-link` の URL（重複を除き、最初に出たセッション・日に 1 回）。トークンの advisor 分は `usage.iterations` にしか無いので、モデル別でだけ別の行にする（トークンの合計には入らない）
- 指示の文面は 15 分以上のものと進行中のものだけを 120 文字までキャッシュに残す。共有モードではセンシティブ指定のセッションをカレンダー・プロジェクト別・長く走れた指示から外す（週の合計値には含む）
- 後から届く値で位置を動かさないよう、12 週の枠・数字・凡例・内訳の高さは未取得でも確保する
- **レート制限の使用率の履歴**は statusLine tee が `<dataDir>/rate-limits-history.jsonl` に溜めている（画面にはまだ出していない）
