import { describe, it, beforeEach, afterEach, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// storage.js は import 時に DATA_DIR を確定するため、import 前に環境変数を設定する
const DATA = mkdtempSync(join(tmpdir(), 'bridge-switch-data-'));
process.env.CLAUDE_BRIDGE_DIR = DATA;

const { JsonlWatcher, nextWatchedSessionId } = await import('../server/jsonl-watcher.js');
const { branchMessage, createTaskNotificationState } = await import('../server/jsonl-utils.js');
const { parseHistoryLines } = await import('../server/claude-sessions.js');
const { Storage } = await import('../server/storage.js');
const { carryMark, detectSessionSwitches } = await import('../client/src/utils/sessionSwitch.js');

afterAll(() => rmSync(DATA, { recursive: true, force: true }));

const OLD = 'aaaaaaaa-0000-4000-8000-000000000001';
const NEW = 'bbbbbbbb-0000-4000-8000-000000000002';

const line = (o) => JSON.stringify(o) + '\n';
const forked = (o) => ({ ...o, forkedFrom: { sessionId: OLD, messageUuid: o.uuid } });
const branchStdout = {
  type: 'system',
  subtype: 'local_command',
  uuid: 'u-branch',
  timestamp: '2026-12-12T00:00:05Z',
  content: `<local-command-stdout>Branched session. You're now in the new one (${NEW}). Back to the original: /resume ${OLD}, or claude -r ${OLD} in a new terminal.</local-command-stdout>`,
  commandRun: { command: 'branch', args: '' },
};
const branchCommand = {
  type: 'system',
  subtype: 'local_command',
  uuid: 'u-branch-cmd',
  timestamp: '2026-12-12T00:00:05Z',
  content:
    '<command-name>/branch</command-name>\n<command-message>branch</command-message>\n<command-args></command-args>',
};
const userRec = (uuid, text) => ({ type: 'user', uuid, timestamp: '2026-12-12T00:00:00Z', message: { content: text } });
const asstRec = (uuid, text) => ({
  type: 'assistant',
  uuid,
  timestamp: '2026-12-12T00:00:01Z',
  message: { content: [{ type: 'text', text }] },
});

describe('nextWatchedSessionId', () => {
  it('監視中とステータスの ID が食い違ったときだけ付け替え先を返す', () => {
    assert.equal(nextWatchedSessionId(OLD, NEW), NEW);
    assert.equal(nextWatchedSessionId(OLD, OLD), null);
    // ステータスを読めなかった・監視先が未解決なら何もしない
    assert.equal(nextWatchedSessionId(OLD, null), null);
    assert.equal(nextWatchedSessionId(null, NEW), null);
  });
});

describe('branchMessage', () => {
  it('/branch の stdout の local_command を role: branch にし、元の ID を拾う', () => {
    assert.deepEqual(branchMessage(branchStdout), {
      role: 'branch',
      content: '',
      fromSessionId: OLD,
      uuid: 'u-branch',
      timestamp: '2026-12-12T00:00:05Z',
    });
  });

  it('元の ID が拾えなければ null のまま出す', () => {
    assert.equal(branchMessage({ ...branchStdout, content: 'Branched session.' }).fromSessionId, null);
  });

  it('コマンド名だけのレコード・他のコマンド（/clear）は出さない', () => {
    assert.equal(branchMessage(branchCommand), null);
    assert.equal(branchMessage({ ...branchStdout, content: '', commandRun: { command: 'clear', args: '' } }), null);
    assert.equal(branchMessage({ type: 'system', subtype: 'away_summary', content: 'x' }), null);
  });

  it('履歴読み込み（parseHistoryLines）では複製行も捨てずに読み、分岐の 1 行を出す', () => {
    const lines = [
      forked(userRec('u1', 'hello')),
      forked(asstRec('a1', 'hi')),
      { type: 'custom-title', customTitle: 'x (Branch)' },
      branchCommand,
      branchStdout,
    ]
      .map((o) => JSON.stringify(o))
      .join('\n');
    const messages = parseHistoryLines(lines);
    assert.deepEqual(
      messages.map((m) => m.role),
      ['human', 'assistant', 'branch'],
    );
    assert.equal(messages[2].fromSessionId, OLD);
  });
});

describe('JsonlWatcher.switchSession', () => {
  let watcher;
  let dir;
  let messages;

  function watchState() {
    const state = {
      bridgeSessionId: 'b1',
      cwd: '/work',
      projectPath: dir,
      targetFile: join(dir, `${OLD}.jsonl`),
      linesRead: 1,
      attachExisting: true,
      onMessage: (m) => messages.push(m),
      pendingTasks: createTaskNotificationState(),
      skipForked: false,
      fsWatcher: null,
      pollTimer: null,
    };
    watcher.watchers.set('b1', state);
    return state;
  }

  beforeEach(() => {
    watcher = new JsonlWatcher();
    dir = mkdtempSync(join(tmpdir(), 'bridge-switch-'));
    messages = [];
    writeFileSync(join(dir, `${OLD}.jsonl`), line(userRec('u1', 'hello')));
  });

  afterEach(() => {
    watcher.stopAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('同じディレクトリの新しい JSONL を先頭から読み、複製行は配らず、分岐の印と新しい行は配る', () => {
    writeFileSync(
      join(dir, `${NEW}.jsonl`),
      [
        forked(userRec('u1', 'hello')),
        forked(asstRec('a1', 'hi')),
        { type: 'custom-title', customTitle: 'x (Branch)' },
        branchCommand,
        branchStdout,
        userRec('u2', 'after branch'),
      ]
        .map(line)
        .join(''),
    );
    const state = watchState();
    let forkedFrom;
    assert.equal(watcher.switchSession('b1', NEW, { onForked: (id) => (forkedFrom = id) }), true);
    assert.equal(state.targetFile, join(dir, `${NEW}.jsonl`));
    assert.deepEqual(watcher.getSessionMeta('b1').claudeSessionId, NEW);
    assert.deepEqual(
      messages.map((m) => m.role),
      ['branch', 'human'],
    );
    assert.equal(messages[0].fromSessionId, OLD);
    assert.equal(messages[1].content, 'after branch');
    assert.equal(forkedFrom, OLD);

    // 以後の追記も新しいファイルから配る
    appendFileSync(join(dir, `${NEW}.jsonl`), line(asstRec('a2', 'reply')));
    watcher._readNewLines(state);
    assert.equal(messages.at(-1).role, 'assistant');
    assert.equal(messages.at(-1).content, 'reply');
  });

  it('/clear 相当（複製行の無い空の JSONL）でも付け替わり、onForked は呼ばれない', () => {
    writeFileSync(join(dir, `${NEW}.jsonl`), '');
    const state = watchState();
    let called = false;
    assert.equal(watcher.switchSession('b1', NEW, { onForked: () => (called = true) }), true);
    assert.deepEqual(messages, []);
    appendFileSync(join(dir, `${NEW}.jsonl`), line(userRec('u9', 'fresh start')));
    watcher._readNewLines(state);
    assert.deepEqual(
      messages.map((m) => m.content),
      ['fresh start'],
    );
    assert.equal(called, false);
  });

  it('新しい JSONL がまだ無ければポーリングで待ち、出てきたら先頭から読む', () => {
    const state = watchState();
    assert.equal(watcher.switchSession('b1', NEW), true);
    assert.ok(state.pollTimer, 'ファイル待ちのポーリングを張る');
    assert.deepEqual(messages, []);
    writeFileSync(join(dir, `${NEW}.jsonl`), line(forked(userRec('u1', 'hello'))) + line(branchStdout));
    watcher._detectNewFile(state);
    assert.equal(state.pollTimer, null);
    assert.deepEqual(
      messages.map((m) => m.role),
      ['branch'],
    );
  });

  it('同じ ID・監視していないタブ・不正な ID・監視先が未解決なら付け替えない', () => {
    const state = watchState();
    assert.equal(watcher.switchSession('b1', OLD), false);
    assert.equal(watcher.switchSession('missing', NEW), false);
    assert.equal(watcher.switchSession('b1', '../x'), false);
    state.targetFile = null;
    assert.equal(watcher.switchSession('b1', NEW), false);
  });

  it('付け替える前の監視先では forkedFrom を持つ行も配る（付け替え先だけで除外する）', () => {
    const state = watchState();
    state.linesRead = 0;
    writeFileSync(state.targetFile, line(forked(userRec('u1', 'hello'))));
    watcher._readNewLines(state);
    assert.equal(messages.length, 1);
  });
});

describe('Storage.copyPinsForBranch', () => {
  const storage = new Storage();
  const pin = { messageUuid: 'a1', role: 'assistant', excerpt: 'x', messageTimestamp: 't', pinnedAt: 'p' };

  it('分岐先にピンが無ければ元のピンを写し、元は残す', () => {
    storage.savePins('src-1', [pin]);
    assert.deepEqual(storage.copyPinsForBranch('src-1', 'dst-1'), [pin]);
    assert.deepEqual(storage.loadPins('dst-1'), [pin]);
    assert.deepEqual(storage.loadPins('src-1'), [pin]);
  });

  it('分岐先に既にピンがあれば上書きしない', () => {
    const other = { ...pin, messageUuid: 'zz' };
    storage.savePins('src-2', [pin]);
    storage.savePins('dst-2', [other]);
    assert.equal(storage.copyPinsForBranch('src-2', 'dst-2'), null);
    assert.deepEqual(storage.loadPins('dst-2'), [other]);
  });

  it('分岐先のピンが空配列なら写す', () => {
    storage.savePins('src-4', [pin]);
    storage.savePins('dst-4', []);
    assert.deepEqual(storage.copyPinsForBranch('src-4', 'dst-4'), [pin]);
  });

  it('元にピンが無い・キーが不正・同じキーなら何もしない', () => {
    assert.equal(storage.copyPinsForBranch('src-3', 'dst-3'), null);
    assert.deepEqual(storage.loadPins('dst-3'), []);
    storage.savePins('src-5', [pin]);
    assert.equal(storage.copyPinsForBranch('src-5', '../evil'), null);
    assert.equal(storage.copyPinsForBranch('src-5', 'src-5'), null);
  });
});

describe('sessionSwitch（クライアントのキーの引き継ぎ）', () => {
  it('detectSessionSwitches は A→B（どちらも非 null）だけを返す', () => {
    const first = detectSessionSwitches(new Map(), [
      { id: 't1', claudeSessionId: 'A' },
      { id: 't2', claudeSessionId: null },
      { id: 't3', claudeSessionId: 'C' },
    ]);
    assert.deepEqual(first.switches, []);
    const second = detectSessionSwitches(first.next, [
      { id: 't1', claudeSessionId: 'B' },
      // null → ID は起動直後の解決で、切り替えではない
      { id: 't2', claudeSessionId: 'D' },
      { id: 't3', claudeSessionId: 'C' },
    ]);
    assert.deepEqual(second.switches, [{ bridgeId: 't1', from: 'A', to: 'B' }]);
    // ID → null（一時的に解決できない）の後に戻っても切り替えに数えない
    const third = detectSessionSwitches(second.next, [{ id: 't1', claudeSessionId: null }]);
    assert.deepEqual(third.switches, []);
  });

  it('carryMark は A に付いていれば B にも付け、A は残す。変化が無ければ同じ参照', () => {
    assert.deepEqual(carryMark(['X', 'A', 'Y'], 'A', 'B'), ['X', 'A', 'B', 'Y']);
    const list = ['X'];
    assert.equal(carryMark(list, 'A', 'B'), list);
    const already = ['A', 'B'];
    assert.equal(carryMark(already, 'A', 'B'), already);
  });
});
