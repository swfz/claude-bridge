import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createSessionOpener } from '../server/open-session.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const FOUND = { sessionId: A, title: 'タイトル', cwd: '/w', projectDir: '-w' };

function setup({ sessions = [], running = [], found = [FOUND], listRunning, resume } = {}) {
  const calls = [];
  const state = { sessions };
  const open = createSessionOpener({
    listSessions: () => state.sessions,
    listRunning: listRunning || (async () => running),
    findSessions: async () => found,
    closeTab: (tab) => calls.push(['close', tab.id]),
  });
  const handlers = {
    activate: (tab) => calls.push(['activate', tab.id]),
    attach: (r, label) => calls.push(['attach', r.paneId, label]),
    resume: async (target, { onOpened }) => {
      calls.push(['resume', target]);
      await resume?.();
      onOpened();
    },
    notify: (message) => calls.push(['notify', message]),
  };
  return { open: (id) => open(id, handlers), calls, state };
}

const RESUMED = ['resume', { claudeSessionId: A, name: 'タイトル', userNamed: false, cwd: '/w', projectDir: '-w' }];

describe('createSessionOpener', () => {
  it('停止中なら JSONL の cwd・置き場で tmux 再開する（大文字の ID・閲覧タブ・死んだタブがあっても）', async () => {
    const sessions = [
      { id: 'r', type: 'readonly', alive: true, claudeSessionId: A },
      { id: 'd', alive: false, claudeSessionId: A },
    ];
    const { open, calls } = setup({ sessions });
    await open(A.toUpperCase());
    assert.deepEqual(calls, [RESUMED]);
  });

  it('タイトルが無ければ ID の先頭 8 文字を名前にする', async () => {
    const { open, calls } = setup({ found: [{ ...FOUND, title: null }] });
    await open(A);
    assert.equal(calls[0][1].name, 'aaaaaaaa');
  });

  const TMUX = { id: 't', type: 'tmux', alive: true, claudeSessionId: A, paneId: '%1', claudePid: 10, status: 'idle' };

  it('claude が動いているタブ（内蔵・起動中の tmux・ペインか pid が一致する tmux）があれば移るだけ', async () => {
    for (const [tab, running] of [
      [{ id: 't', alive: true, claudeSessionId: A }, []],
      [{ ...TMUX, status: 'starting', claudePid: null }, []],
      [TMUX, [{ sessionId: A, paneId: '%1', pid: 99 }]],
      [TMUX, [{ sessionId: A, paneId: null, pid: 10 }]],
    ]) {
      const { open, calls } = setup({ sessions: [tab], running });
      await open(A);
      assert.deepEqual(calls, [['activate', 't']]);
    }
  });

  it('claude が終わった tmux タブには移らず、開き直してから外す（人が付けた名前は引き継ぐ）', async () => {
    const stopped = setup({ sessions: [{ ...TMUX, name: '手で付けた名前', userNamed: true }] });
    await stopped.open(A);
    assert.deepEqual(stopped.calls, [
      ['resume', { ...RESUMED[1], name: '手で付けた名前', userNamed: true }],
      ['close', 't'],
    ]);

    // 別のペインで起動し直していれば、そのペインに接続する
    const moved = setup({
      sessions: [{ ...TMUX, claudePid: null, status: 'failed' }],
      running: [{ sessionId: A, paneId: '%7', pid: 11 }],
    });
    await moved.open(A);
    assert.deepEqual(moved.calls, [
      ['attach', '%7', { name: 'タイトル', userNamed: false }],
      ['close', 't'],
    ]);
  });

  it('再開に失敗したら古いタブは残す', async () => {
    const { open, calls } = setup({
      sessions: [TMUX],
      resume: async () => {
        throw new Error('boom');
      },
    });
    await open(A);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['resume', 'notify'],
    );
  });

  it('調べている間にタブができたらそちらへ移る', async () => {
    const ctx = setup({
      listRunning: async () => {
        ctx.state.sessions = [{ ...TMUX, status: 'starting' }];
        return [];
      },
    });
    await ctx.open(A);
    assert.deepEqual(ctx.calls, [['activate', 't']]);
  });

  it('tmux で起動中ならペインに接続、tmux 外で起動中なら開かずに知らせる', async () => {
    const tmux = setup({ running: [{ sessionId: A }, { sessionId: A, paneId: '%3' }] });
    await tmux.open(A);
    assert.deepEqual(tmux.calls, [['attach', '%3', { name: 'タイトル', userNamed: false }]]);

    const outside = setup({ running: [{ sessionId: A, paneId: null }] });
    await outside.open(A);
    assert.equal(outside.calls.length, 1);
    assert.match(outside.calls[0][1], /tmux 外で起動中/);
  });

  it('見つからない・前方一致だけ・不正な ID は知らせる', async () => {
    for (const found of [[], [{ ...FOUND, sessionId: `${A}0` }]]) {
      const { open, calls } = setup({ found });
      await open(A);
      assert.equal(calls.length, 1);
      assert.match(calls[0][1], /見つかりません/);
    }
    for (const id of ['../x', '', null, `${A}; ls`]) {
      const { open, calls } = setup();
      await open(id);
      assert.deepEqual(calls, [['notify', 'セッション ID の形式が不正です']]);
    }
  });

  it('連打しても 1 回だけ再開し、終われば（失敗しても）また開ける', async () => {
    let fail = true;
    const { open, calls } = setup({
      resume: async () => {
        if (fail) throw new Error('boom');
      },
    });
    await Promise.all([open(A), open(A)]);
    assert.deepEqual(calls, [RESUMED, ['notify', `セッション ${A} を開けませんでした: boom`]]);
    fail = false;
    await open(A);
    assert.equal(calls.length, 3);
  });
});
