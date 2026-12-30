import pty from 'node-pty';
import { randomUUID } from 'crypto';
// @xterm/headless は CJS なので named import できない
import xtermHeadless from '@xterm/headless';
import { readStatusByPid } from './claude-session-meta.js';
import { assertValidChoiceKeys, sanitizeChoiceText, toPtySequence, CHOICE_KEY_DELAY_MS } from './choice-keys.js';
import { parseBtwOverlay, createBtwEscapeGuard, closeBtwOverlayBeforeInput } from './btw-overlay.js';

const { Terminal } = xtermHeadless;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
// 本文を書いてから確定用 Enter を送るまでの間隔
const ENTER_DELAY_MS = 120;
// /btw のオーバーレイを閉じてから入力欄が戻るまでの待ち
const BTW_CLOSE_DELAY_MS = 300;
// ブリッジが Escape を送ってから次の Escape を送らない間（閉じる遅延＋描き直しの猶予）
const BTW_ESCAPE_COOLDOWN_MS = 1_000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Session {
  constructor({ id, name, cwd, args = [], userNamed }) {
    this.id = id;
    this.name = name;
    // 人が付けた名前か（タブ名の定期更新で上書きしない。server/tab-title.js）
    this.userNamed = Boolean(userNamed);
    this.cwd = cwd;
    this.args = args;
    this.createdAt = new Date().toISOString();
    this.status = null;
    this.waitingFor = null;
    this._outputCallbacks = [];
    this._exitCallbacks = [];
    this._process = null;
    // write と /btw の操作を直列にする鎖（画面の判定と送信を入れ違わせない）
    this._writeChain = Promise.resolve();
    // /btw のオーバーレイを閉じる Escape の連打よけ
    this._btwEscapeGuard = createBtwEscapeGuard({ cooldownMs: BTW_ESCAPE_COOLDOWN_MS });
    this._outputBuffer = [];
    this._outputBufferSize = 0;
    this._maxBufferSize = 1024 * 1024; // 1MB
    // 生の ANSI 出力からは「今の画面」が分からないので、選択肢プロンプトを読むために
    // ヘッドレス端末で画面を再現する（tmux セッションの capture-pane に相当）
    this._term = new Terminal({
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      allowProposedApi: true,
    });
  }

  start() {
    this._process = pty.spawn('claude', this.args, {
      name: 'xterm-256color',
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd: this.cwd,
      env: { ...process.env, TERM: 'xterm-256color' },
    });

    this._process.onData((data) => {
      this._outputBuffer.push(data);
      this._outputBufferSize += data.length;
      while (this._outputBufferSize > this._maxBufferSize) {
        const removed = this._outputBuffer.shift();
        this._outputBufferSize -= removed.length;
      }
      this._term?.write(data);
      for (const cb of this._outputCallbacks) {
        cb(data);
      }
    });

    this._process.onExit(({ exitCode }) => {
      console.log(`Session ${this.id} (${this.name}) exited with code ${exitCode}`);
      this._process = null;
      for (const cb of this._exitCallbacks) {
        cb(exitCode);
      }
    });
  }

  // 鎖の後ろに処理を並べる。失敗しても鎖を reject のまま残さない（以後の write が届かなくなるため）
  _enqueue(fn) {
    const result = this._writeChain.then(fn);
    this._writeChain = result.catch((e) => console.error(`Session ${this.id}: write failed:`, e.message));
    return result;
  }

  // 本文を送る。/btw のオーバーレイが開いたままだと普通の文字は捨てられ、c / f / x / tab は
  // ホットキーとして食われるので、送る直前に画面を読み（ヘッドレス端末の未処理の書き込みも反映してから）、
  // 開いていれば閉じたのを確かめてから送る（closeBtwOverlayBeforeInput。閉じられなければ送らない）
  write(text) {
    if (!this._process) return Promise.resolve();
    // 呼び出し側は待たずに投げっぱなしにするので、失敗は鎖の中でログに出して reject させない
    return this._enqueue(async () => {
      const { state } = await closeBtwOverlayBeforeInput({
        screen: await this.getScreenText(),
        readScreen: () => this.getScreenText(),
        sendEscape: () => this._process?.write(toPtySequence('Escape')),
        guard: this._btwEscapeGuard,
        closeDelayMs: BTW_CLOSE_DELAY_MS,
        sleep: delay,
      });
      if (state === 'stuck') {
        // 開いたままのオーバーレイに本文を入れると c / f / x / tab がホットキーとして効くので送らない
        console.error(`Session ${this.id}: /btw のオーバーレイを閉じられなかったので、本文は送らずに捨てます`);
        return;
      }
      if (state === 'closed') console.log(`Session ${this.id}: /btw のオーバーレイが開いていたので閉じてから送ります`);
      await this._writeNow(text);
    }).catch(() => {});
  }

  // 本文と確定用の Enter を送る。Enter まで送り終えてから resolve する（続く write と入れ違わないように）
  async _writeNow(text) {
    if (!this._process) return;
    // \n → \r に変換して PTY に送る
    const body = text.replace(/\n/g, '\r');
    const m = /^([\s\S]*?)(\r+)$/.exec(body);
    if (!m) {
      this._process.write(body);
      return;
    }
    // 本文と末尾の改行を一度に書くと Claude Code の TUI が「複数行入力の改行」と扱って
    // 送信されないため、確定用の Enter だけ少し遅らせて送る（tmux 側も send-keys を分けている）
    this._process.write(m[1]);
    await delay(ENTER_DELAY_MS);
    this._process?.write('\r');
  }

  // /btw のオーバーレイの操作（閉じる・スクロール）。write と同じ鎖に載せ、画面の判定と送信を鎖の中で行う。
  // 戻り値: { open: 送る直前にオーバーレイが開いていたか, sent: 送ったか }
  sendBtwKeys(keys) {
    const list = assertValidChoiceKeys(keys);
    return this._enqueue(async () => {
      if (!this._process || !parseBtwOverlay(await this.getScreenText())) return { open: false, sent: false };
      const toSend = list.filter((k) => k !== 'Escape' || this._btwEscapeGuard.tryEscape());
      if (toSend.length === 0) return { open: true, sent: false };
      await this.sendChoiceKeys(toSend);
      return { open: true, sent: true };
    });
  }

  // 選択肢プロンプトの操作。write と違い改行を足さないので数字キー1つを送れる
  async sendChoiceKeys(keys) {
    if (!this._process) return;
    const list = assertValidChoiceKeys(keys);
    for (const [i, key] of list.entries()) {
      if (i > 0) await delay(CHOICE_KEY_DELAY_MS);
      this._process.write(toPtySequence(key));
    }
  }

  // 自由入力（"Type something"）用。Enter は付けない
  sendChoiceText(text) {
    const body = sanitizeChoiceText(text);
    if (!this._process || !body) return;
    this._process.write(body);
  }

  // ヘッドレス端末で再現した「今の画面」を返す（選択肢プロンプトのパース用）
  async getScreenText() {
    if (!this._term) return '';
    // write は非同期に処理されるので、空 write のコールバックで反映を待つ
    await new Promise((resolve) => this._term.write('', resolve));
    const buf = this._term.buffer.active;
    const lines = [];
    for (let y = buf.baseY; y < buf.baseY + this._term.rows; y++) {
      const line = buf.getLine(y);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines.join('\n');
  }

  get claudePid() {
    return this._process?.pid ?? null;
  }

  resize(cols, rows) {
    if (this._process && cols > 0 && rows > 0) {
      this._process.resize(cols, rows);
      this._term.resize(cols, rows);
    }
  }

  kill() {
    if (this._process) {
      this._process.kill();
      this._process = null;
    }
    if (this._term) {
      this._term.dispose();
      this._term = null;
    }
  }

  getOutputBuffer() {
    return this._outputBuffer.join('');
  }

  onOutput(cb) {
    this._outputCallbacks.push(cb);
  }

  onExit(cb) {
    this._exitCallbacks.push(cb);
  }

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      createdAt: this.createdAt,
      ...(this.userNamed ? { userNamed: true } : {}),
      alive: this._process !== null,
      status: this.status,
      waitingFor: this.waitingFor,
    };
  }
}

export class SessionManager {
  constructor(storage) {
    this.storage = storage;
    this.sessions = new Map();
    // サーバー再起動後に復元表示する過去セッション（プロセスなし）
    this.pastSessions = storage.loadSessions().map((s) => ({
      ...s,
      alive: false,
    }));
  }

  createSession({ name, cwd, userNamed }) {
    const id = randomUUID().slice(0, 8);
    const session = new Session({ id, name, cwd, userNamed });
    session.start();
    this.sessions.set(id, session);
    this.pastSessions = this.pastSessions.filter((p) => p.id !== id);
    this._persist();
    return session;
  }

  createSessionWithArgs({ name, cwd, args, userNamed }) {
    const id = randomUUID().slice(0, 8);
    const session = new Session({ id, name, cwd, args, userNamed });
    session.start();
    this.sessions.set(id, session);
    this.pastSessions = this.pastSessions.filter((p) => p.id !== id);
    this._persist();
    return session;
  }

  getSession(id) {
    return this.sessions.get(id) || null;
  }

  killSession(id) {
    const session = this.sessions.get(id);
    if (session) {
      session.kill();
      this.sessions.delete(id);
      this._persist();
    }
  }

  // restart: 過去セッションと同じ名前・cwd で新規セッションを起動
  restartSession(pastSessionId) {
    const past = this.pastSessions.find((p) => p.id === pastSessionId);
    if (!past) return null;
    this.pastSessions = this.pastSessions.filter((p) => p.id !== pastSessionId);
    return this.createSession({ name: past.name, cwd: past.cwd, userNamed: past.userNamed });
  }

  removePastSession(pastSessionId) {
    this.pastSessions = this.pastSessions.filter((p) => p.id !== pastSessionId);
    this._persist();
  }

  listSessions() {
    const active = Array.from(this.sessions.values()).map((s) => s.toJSON());
    return [...active, ...this.pastSessions];
  }

  // タブ名を変えたあと、再起動後に表示する sessions.json にも反映する
  persist() {
    this._persist();
  }

  // 生きているセッションの実体（画面読み取り等に使う）
  activeSessions() {
    return Array.from(this.sessions.values());
  }

  // 各セッションの status / waitingFor を最新化。変化があれば true を返す
  // （waitingFor は選択肢待ちの検知に使う）
  async refreshStatuses({ readStatus = readStatusByPid } = {}) {
    let changed = false;
    for (const s of this.sessions.values()) {
      const pid = s.claudePid;
      if (pid == null) continue;
      const { status, waitingFor, version, sessionId, name } = await readStatus(pid);
      // 今そのプロセスが書いている会話の ID（/branch・/clear で変わる）。読めなかった回は前の値を保つ
      if (sessionId) s.statusSessionId = sessionId;
      // Claude 側の生の名前（`-n` / `/rename`）。子セッションの親の解決に使う（child-session.js）
      if (name && name !== s.claudeName) {
        s.claudeName = name;
        changed = true;
      }
      // 形式のずれの判定用に、ステータスファイルの生の値を持つ（status はブリッジが 'starting' 等を入れる）
      s.rawStatus = { status, waitingFor };
      // バージョンは表示に使わないので changed には数えない（形式のずれの記録用）
      if (version) s.claudeVersion = version;
      if (status !== s.status || waitingFor !== s.waitingFor) {
        s.status = status;
        s.waitingFor = waitingFor;
        changed = true;
      }
    }
    return changed;
  }

  _persist() {
    const active = Array.from(this.sessions.values()).map((s) => s.toJSON());
    this.storage.saveSessions(active);
  }
}

// claude プロセスを起動せず、既存セッションの JSONL を読むだけの閲覧専用セッション。
// 動いているセッションの会話を閲覧し、レビュー・inbox 経由の送信をするための入れ物。
// PTY を持たないので write は no-op（送信は inbox 経由）。
export class ReadonlySession {
  constructor({ id, name, cwd, claudeSessionId, projectDir, userNamed, agent }) {
    this.id = id;
    this.name = name;
    // 人が付けた名前か（タブ名の定期更新で上書きしない。server/tab-title.js）
    this.userNamed = Boolean(userNamed);
    this.cwd = cwd;
    // agent が 'codex' のときは Codex の会話 ID（server/codex-sessions.js。projectDir は無い）
    this.claudeSessionId = claudeSessionId;
    this.projectDir = projectDir;
    this.agent = agent === 'codex' ? 'codex' : null;
    this.createdAt = new Date().toISOString();
    this.type = 'readonly';
  }

  // 閲覧専用: Claude へは送信しない
  write() {}
  resize() {}
  kill() {}
  getOutputBuffer() {
    return '';
  }
  onOutput() {}
  onExit() {}

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      claudeSessionId: this.claudeSessionId,
      projectDir: this.projectDir,
      createdAt: this.createdAt,
      ...(this.userNamed ? { userNamed: true } : {}),
      ...(this.agent ? { agent: this.agent } : {}),
      alive: true,
      type: 'readonly',
    };
  }
}

export class ReadonlySessionManager {
  constructor() {
    this.sessions = new Map();
  }

  // id は再起動後の復元（open-tabs.js）で前回のブリッジ ID を引き継ぐときだけ渡す
  create({ id: requestedId, name, cwd, claudeSessionId, projectDir, userNamed, agent }) {
    const id = requestedId && !this.sessions.has(requestedId) ? requestedId : randomUUID().slice(0, 8);
    const session = new ReadonlySession({
      id,
      name,
      cwd,
      claudeSessionId,
      projectDir,
      userNamed,
      agent,
    });
    this.sessions.set(id, session);
    return session;
  }

  getSession(id) {
    return this.sessions.get(id) || null;
  }

  remove(id) {
    this.sessions.delete(id);
  }

  listSessions() {
    return Array.from(this.sessions.values()).map((s) => s.toJSON());
  }

  // 開いている閲覧タブの実体（タブ名の定期更新に使う）
  activeSessions() {
    return Array.from(this.sessions.values());
  }
}
