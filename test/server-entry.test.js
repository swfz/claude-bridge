import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

// server/index.js（エントリポイント）は export が無く import すると listen するので、
// 子プロセスとして実際に起動し、HTTP と WebSocket の口を外から叩く。
// 他のテストはルーティングを再現した偽サーバーで確かめており、index.js 自体の回帰はここでしか検知できない

const ENTRY = fileURLToPath(new URL('../server/index.js', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STARTUP_TIMEOUT_MS = 15000;
const MESSAGE_TIMEOUT_MS = 5000;

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

// listening の出力を待つ。起動に失敗して先に終了した・時間内に出なければ reject（無限に待たない）
function waitForListening(child) {
  return new Promise((resolveReady, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`server did not start within ${STARTUP_TIMEOUT_MS}ms:\n${output}`));
    }, STARTUP_TIMEOUT_MS);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('Claude Bridge server listening')) {
        cleanup();
        resolveReady();
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`server exited before listening (code=${code}, signal=${signal}):\n${output}`));
    };
    function cleanup() {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
    }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', onExit);
  });
}

function stopChild(child) {
  return new Promise((resolveStop) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolveStop();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill('SIGTERM');
  });
}

// 届いたメッセージを溜めておき、type で待つ（接続直後に複数のメッセージがまとめて届くため）
function openClient(url) {
  return new Promise((resolveOpen, reject) => {
    const ws = new WebSocket(url);
    const received = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    const client = {
      ws,
      received,
      send: (data) => ws.send(typeof data === 'string' ? data : JSON.stringify(data)),
      // since: 既に届いたもののうち、何件目以降を探すか（同じ type の古い応答を拾わないため）
      waitFor(type, { since = 0, where = () => true } = {}) {
        const match = (m) => m.type === type && where(m);
        const found = received.slice(since).find(match);
        if (found) return Promise.resolve(found);
        return new Promise((resolveMsg, rejectMsg) => {
          const w = { match, resolve: resolveMsg };
          w.timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            rejectMsg(new Error(`timed out waiting for ${type}`));
          }, MESSAGE_TIMEOUT_MS);
          waiters.push(w);
        });
      },
      close: () =>
        new Promise((resolveClose) => {
          if (ws.readyState === WebSocket.CLOSED) return resolveClose();
          ws.once('close', resolveClose);
          ws.close();
        }),
    };
    ws.once('open', () => resolveOpen(client));
    ws.once('error', reject);
  });
}

describe('server/index.js を子プロセスで起動したスモークテスト', () => {
  let child;
  let base;
  let wsUrl;
  let dir;
  let dataDir;
  let file;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bridge-entry-'));
    dataDir = join(dir, 'data');
    const home = join(dir, 'home');
    await Promise.all(
      [dataDir, home, join(dir, 'projects'), join(dir, 'sessions'), join(dir, 'shell-tasks')].map((d) =>
        mkdir(d, { recursive: true }),
      ),
    );
    file = join(home, 'note.md');
    await writeFile(file, '# hello\n');
    await symlink(file, join(home, 'link.md'));
    await mkdir(join(home, 'sub'));
    await writeFile(join(home, 'sub', 'a.txt'), 'a');

    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws`;
    child = spawn(process.execPath, [ENTRY], {
      cwd: ROOT,
      env: {
        ...process.env,
        // ~/.claude などの実環境を読まないよう HOME も一時ディレクトリに向ける
        HOME: home,
        PORT: String(port),
        CLAUDE_BRIDGE_DIR: dataDir,
        CLAUDE_BRIDGE_PROJECTS_DIR: join(dir, 'projects'),
        CLAUDE_BRIDGE_SESSIONS_DIR: join(dir, 'sessions'),
        CLAUDE_BRIDGE_SHELL_TASKS_ROOT: join(dir, 'shell-tasks'),
        CLAUDE_BRIDGE_DISABLE_GH: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForListening(child);
    } catch (err) {
      await stopChild(child);
      throw err;
    }
  });

  afterAll(async () => {
    await stopChild(child);
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  describe('HTTP', () => {
    it('/preview は通常ファイルを 200 で返す', async () => {
      const res = await fetch(`${base}/preview?path=${encodeURIComponent(file)}`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '# hello\n');
    });

    it('/preview はシンボリックリンクを 403 で拒否する', async () => {
      const res = await fetch(`${base}/preview?path=${encodeURIComponent(join(dir, 'home', 'link.md'))}`);
      assert.equal(res.status, 403);
      assert.match(await res.text(), /symlinks not allowed/);
    });

    it('/preview は home・/tmp の外を 403 で拒否する', async () => {
      const res = await fetch(`${base}/preview?path=${encodeURIComponent('/etc/passwd')}`);
      assert.equal(res.status, 403);
    });

    it('/preview は .. で外へ出るパスを 403 で拒否する', async () => {
      const escaped = `${dir}/../../../../../../etc/passwd`;
      const res = await fetch(`${base}/preview?path=${encodeURIComponent(escaped)}`);
      assert.equal(res.status, 403);
    });

    it('/preview は存在しないパスを 404、path 無しを 400 で返す', async () => {
      const missing = await fetch(`${base}/preview?path=${encodeURIComponent(join(dir, 'home', 'nope.md'))}`);
      assert.equal(missing.status, 404);
      const noPath = await fetch(`${base}/preview`);
      assert.equal(noPath.status, 400);
    });

    it('/file-exists はプレビューできるファイルだけ exists: true', async () => {
      const ok = await (await fetch(`${base}/file-exists?path=${encodeURIComponent(file)}`)).json();
      assert.deepEqual(ok, { exists: true });
      const link = await (
        await fetch(`${base}/file-exists?path=${encodeURIComponent(join(dir, 'home', 'link.md'))}`)
      ).json();
      assert.deepEqual(link, { exists: false });
      const outside = await (await fetch(`${base}/file-exists?path=${encodeURIComponent('/etc/passwd')}`)).json();
      assert.deepEqual(outside, { exists: false });
    });

    it('/ls はディレクトリ先頭で一覧を返し、外は 403', async () => {
      const res = await fetch(`${base}/ls?path=${encodeURIComponent(join(dir, 'home'))}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      // シンボリックリンク（link.md）は出さない
      assert.deepEqual(body.entries, [
        { name: 'sub', type: 'dir' },
        { name: 'note.md', type: 'file' },
      ]);
      const outside = await fetch(`${base}/ls?path=/etc`);
      assert.equal(outside.status, 403);
    });

    it('/roots は home と /tmp を返す', async () => {
      const body = await (await fetch(`${base}/roots`)).json();
      assert.deepEqual(body, { home: join(dir, 'home'), tmp: '/tmp', homeTmp: null });
    });
  });

  describe('WebSocket', () => {
    it('接続直後に server_hello と session_list が届く', async () => {
      const client = await openClient(wsUrl);
      try {
        const hello = await client.waitFor('server_hello');
        assert.equal(typeof hello.bootId, 'string');
        const list = await client.waitFor('session_list');
        assert.ok(Array.isArray(list.sessions));
        assert.equal(list.sessions.length, 0);
      } finally {
        await client.close();
      }
    });

    it('list_running_sessions に running_sessions で応答する', async () => {
      const client = await openClient(wsUrl);
      try {
        await client.waitFor('session_list');
        const since = client.received.length;
        client.send({ type: 'list_running_sessions' });
        const res = await client.waitFor('running_sessions', { since });
        assert.deepEqual(res.sessions, []);
      } finally {
        await client.close();
      }
    });

    it('pin_message → get_pins → unpin_message が往復し、データディレクトリに保存される', async () => {
      const client = await openClient(wsUrl);
      const sessionId = 'smoke-session';
      try {
        await client.waitFor('session_list');
        let since = client.received.length;
        client.send({ type: 'pin_message', sessionId, messageUuid: 'uuid-1', role: 'human', excerpt: 'hello' });
        const pinned = await client.waitFor('pins_update', { since });
        assert.deepEqual(
          pinned.pins.map((p) => [p.messageUuid, p.role, p.excerpt]),
          [['uuid-1', 'human', 'hello']],
        );
        const saved = JSON.parse(await readFile(join(dataDir, `pins-${sessionId}.json`), 'utf-8'));
        assert.equal(saved.length, 1);

        since = client.received.length;
        client.send({ type: 'get_pins', sessionId });
        const got = await client.waitFor('pins_update', { since });
        assert.deepEqual(
          got.pins.map((p) => p.messageUuid),
          ['uuid-1'],
        );

        since = client.received.length;
        client.send({ type: 'unpin_message', sessionId, messageUuid: 'uuid-1' });
        const unpinned = await client.waitFor('pins_update', { since });
        assert.deepEqual(unpinned.pins, []);
        assert.deepEqual(JSON.parse(await readFile(join(dataDir, `pins-${sessionId}.json`), 'utf-8')), []);
      } finally {
        await client.close();
      }
    });

    it('不正な JSON を送ってもサーバーは落ちず、続けて応答する', async () => {
      const client = await openClient(wsUrl);
      try {
        await client.waitFor('session_list');
        client.send('{not json');
        client.send({ type: 'unknown_message_type' });
        const since = client.received.length;
        client.send({ type: 'get_pins', sessionId: 'after-bad-json' });
        const res = await client.waitFor('pins_update', { since });
        assert.deepEqual(res.pins, []);
        assert.equal(child.exitCode, null);
        const http = await fetch(`${base}/roots`);
        assert.equal(http.status, 200);
      } finally {
        await client.close();
      }
    });
  });
});
