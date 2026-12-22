import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, stat, writeFile } from 'fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { createIncrementalReader } from '../server/jsonl-incremental.js';
import { createPrStateReader } from '../server/pr-state.js';
import { closeScanStore, createScanStore, getScanStore, openScanStore } from '../server/scan-store.js';
import { clearSessionScanCache, readSessionScan } from '../server/session-scan.js';

const line = (record) => JSON.stringify(record) + '\n';

let dir;
let dbFile;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cb-scan-store-'));
  dbFile = join(dir, 'data', 'scan-cache.db');
});
afterEach(async () => {
  closeScanStore();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

// 新しい reader を作る＝プロセスを起動し直したのと同じ（メモリは空、DB は残る）
function makeReader({ version = 1 } = {}) {
  const seen = [];
  const reader = createIncrementalReader({
    prefilter: (l) => (seen.push(l), true),
    collect: (record, value) => value.add(record.n),
    createValue: () => new Set(),
    persist: { kind: 'test', version, serialize: (v) => [...v], deserialize: (v) => new Set(v) },
  });
  return { reader, seen };
}

describe('scan-store と差分走査', () => {
  it('再起動後は読み直さず、追記があればその分だけ読む', async () => {
    openScanStore(dbFile);
    const file = join(dir, 's.jsonl');
    await writeFile(file, line({ n: 1 }) + line({ n: 2 }));
    await makeReader().reader.read(file);

    const second = makeReader();
    assert.deepEqual([...(await second.reader.read(file))], [1, 2]);
    assert.equal(second.seen.length, 0);

    await appendFile(file, line({ n: 3 }));
    const third = makeReader();
    assert.deepEqual([...(await third.reader.read(file))], [1, 2, 3]);
    assert.equal(third.seen.length, 1);
  });

  it('縮んだファイル・版の違う結果は先頭から読み直す', async () => {
    openScanStore(dbFile);
    const file = join(dir, 's.jsonl');
    await writeFile(file, line({ n: 1 }) + line({ n: 2 }));
    await makeReader().reader.read(file);
    assert.deepEqual([...(await makeReader({ version: 2 }).reader.read(file))], [1, 2]);

    await writeFile(file, line({ n: 9 }));
    assert.deepEqual([...(await makeReader({ version: 2 }).reader.read(file))], [9]);
  });

  it('途中で読めなかった結果は保存しない', async () => {
    openScanStore(dbFile);
    const file = join(dir, 'later.jsonl');
    const info = { mtimeMs: 5, size: 8 };
    assert.equal((await makeReader().reader.read(file, info)).size, 0);
    assert.equal(getScanStore().getScan('test', 1, file), null);
  });

  it('clear() は保存済みの結果も捨てる', async () => {
    openScanStore(dbFile);
    const file = join(dir, 's.jsonl');
    await writeFile(file, line({ n: 1 }));
    const { reader } = makeReader();
    await reader.read(file);
    reader.clear();
    const again = makeReader();
    await again.reader.read(file);
    assert.equal(again.seen.length, 1);
  });

  it('セッションの走査結果が Set も含めて元に戻る', async () => {
    openScanStore(dbFile);
    const file = join(dir, 's.jsonl');
    await writeFile(
      file,
      line({ type: 'ai-title', aiTitle: 'タイトル' }) +
        line({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Write', id: 'w', input: { file_path: '/a/b.js' } }] },
        }) +
        line({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Bash', id: 'p', input: { command: 'git push' } }] },
        }) +
        line({ type: 'pr-link', prUrl: 'https://github.com/a/b/pull/1' }),
    );
    const first = await readSessionScan(file);
    const saved = getScanStore().getScan('session', 1, file);
    clearSessionScanCache();
    // 保存した行を戻して、メモリが空の状態で読む
    getScanStore().putScan('session', 1, file, saved);
    const restored = await readSessionScan(file);
    assert.notEqual(restored, first);
    assert.deepEqual(restored, first);
    assert.deepEqual([...restored.editedFiles], ['/a/b.js']);
    clearSessionScanCache();
  });
});

describe('scan-store と PR の状態', () => {
  const url = (n) => `https://github.com/a/b/pull/${n}`;
  const savedIn = (store) => ({ get: store.getPrState, put: store.putPrState, clear: store.clearPrStates });

  it('merged だけを残し、変わり得る closed / open / unknown は聞き直す', async () => {
    const store = openScanStore(dbFile);
    const states = { [url(1)]: 'merged', [url(2)]: 'closed', [url(3)]: 'open', [url(4)]: 'unknown' };
    const urls = Object.keys(states);
    const first = createPrStateReader({ run: async (u) => states[u], saved: savedIn(store) });
    await Promise.all(urls.map(first.get));

    const asked = [];
    const second = createPrStateReader({ run: async (u) => (asked.push(u), states[u]), saved: savedIn(store) });
    assert.deepEqual(await Promise.all(urls.map(second.get)), Object.values(states));
    assert.deepEqual(asked, [url(2), url(3), url(4)]);

    second.clear();
    assert.equal(store.getPrState(url(1)), null);
  });
});

describe('scan-store のファイル', () => {
  it('新しい DB を複数のプロセスが同時に開いても、全部が使える', async () => {
    const url = new URL('../server/scan-store.js', import.meta.url).href;
    const code = `const { createScanStore } = await import(${JSON.stringify(url)});
      const s = createScanStore(${JSON.stringify(dbFile)}); s.putPrState(String(process.pid), 'merged');
      console.log(s.getPrState(String(process.pid)));`;
    const run = promisify(execFile);
    const outs = await Promise.all(
      Array.from({ length: 4 }, () => run(process.execPath, ['--input-type=module', '-e', code])),
    );
    assert.deepEqual(
      outs.map((o) => o.stdout.trim()),
      Array(4).fill('merged'),
    );
  });

  it('本体も WAL も本人だけが読める権限で作る', async () => {
    const store = createScanStore(dbFile);
    store.putPrState('u', 'merged');
    for (const f of [dbFile, `${dbFile}-wal`]) assert.equal((await stat(f)).mode & 0o777, 0o600);
    store.close();
  });

  it('版が違う DB は作り直す', () => {
    const store = createScanStore(dbFile);
    store.putPrState('u', 'merged');
    store.close();
    const db = new DatabaseSync(dbFile);
    db.exec('PRAGMA user_version = 999');
    db.close();
    const next = createScanStore(dbFile);
    assert.equal(next.getPrState('u'), null);
    next.close();
  });

  it('消えたファイルの行を落とす', () => {
    const store = createScanStore(dbFile);
    const row = { mtimeMs: 1, size: 1, offset: 1, value: [] };
    store.putScan('k', 1, '/gone', row);
    store.putScan('k', 1, '/here', row);
    assert.equal(
      store.prune((p) => p === '/here'),
      1,
    );
    assert.equal(store.getScan('k', 1, '/gone'), null);
    assert.deepEqual(store.getScan('k', 1, '/here'), row);
    store.close();
  });

  it('壊れた DB は開かずにメモリだけで動く', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = join(dir, 'broken.db');
    await writeFile(broken, 'not a database'.repeat(100));
    assert.equal(openScanStore(broken), null);
    assert.equal(error.mock.calls.length, 1);
    const file = join(dir, 's.jsonl');
    await writeFile(file, line({ n: 1 }));
    assert.deepEqual([...(await makeReader().reader.read(file))], [1]);
  });

  it('使用中に失敗しても throw せず、ログは 1 回だけ', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = createScanStore(dbFile);
    store.close();
    assert.equal(store.getScan('k', 1, 'x'), null);
    assert.equal(store.getPrState('u'), null);
    store.putPrState('u', 'merged');
    assert.equal(store.prune(), 0);
    assert.equal(error.mock.calls.length, 1);
  });
});
