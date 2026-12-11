import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createForkParentOpener, tmuxSessionNameOf } from '../server/fork-parent.js';
import { applyReadonlyReplacements, createReplacementLog, planReadonlyReplacements } from '../server/tab-replace.js';
import { orderForReplacement, replacedActiveId, replacedTabIds } from '../client/src/utils/tabReplace.js';
import { applyTabOrder } from '../client/src/utils/tabOrder.js';
import { buildTabGroups, flattenTabGroups, forkDepthOf, nestForkedTabs } from '../client/src/utils/tabGroups.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

// 分岐元を開き直す opener を、外との出入りを全部記録する偽物で組み立てる
function makeOpener({ sessions = [], running = [], resume, resolveCwd, listRunning, sessionCwd, resumeEnabled } = {}) {
  const calls = { resume: [], tmuxTabs: [], readonlyTabs: [], errors: [], changes: 0, resumed: [] };
  const state = { sessions: [...sessions] };
  const opener = createForkParentOpener({
    listSessions: () => state.sessions,
    listRunning: listRunning || (async () => running),
    resolveCwd: resolveCwd || (async ({ cwd }) => ({ cwd })),
    resumeInTmux:
      resume ||
      (async (args) => {
        calls.resume.push(args);
        const pane = { paneId: '%9', target: `${args.tmuxSession || 'main'}:5.0`, windowName: 'w' };
        args.onWindowCreated(pane);
        return pane;
      }),
    openTmuxTab: (args) => {
      calls.tmuxTabs.push(args);
      const tab = { id: `t${calls.tmuxTabs.length}`, type: 'tmux', claudePid: null, ...args };
      state.sessions.push(tab);
      return tab;
    },
    openReadonlyTab: (args) => {
      calls.readonlyTabs.push(args);
      const tab = { id: `r${calls.readonlyTabs.length}`, type: 'readonly', ...args };
      state.sessions.push(tab);
      return tab;
    },
    onChange: () => calls.changes++,
    onResumed: (pane, info) => calls.resumed.push({ pane, info }),
    notifyError: (m) => calls.errors.push(m),
    log: () => {},
    sessionCwd,
    resumeEnabled,
  });
  return { opener, calls, state };
}

const child = { name: 'タイトル', cwd: '/home/u/gh/app', type: 'tmux', target: 'work:3.0' };

describe('tmuxSessionNameOf', () => {
  it('target のセッション名を取り出し、使えない名前は null', () => {
    assert.equal(tmuxSessionNameOf('work:3.0'), 'work');
    assert.equal(tmuxSessionNameOf('my.sess-1:0.1'), 'my.sess-1');
    assert.equal(tmuxSessionNameOf('bad name:0.1'), null);
    assert.equal(tmuxSessionNameOf('$(rm):0.1'), null);
    assert.equal(tmuxSessionNameOf(':0.1'), null);
    assert.equal(tmuxSessionNameOf(null), null);
  });
});

describe('createForkParentOpener', () => {
  it('分岐元を分岐先と同じ tmux セッションに resume し、tmux タブとして開く', async () => {
    const { opener, calls } = makeOpener({ sessions: [{ id: 'b', type: 'tmux', claudeSessionId: B }] });
    const result = await opener.open({ forkedFromId: A, previousId: A, child, projectDir: '-home-u-gh-app' });
    assert.equal(result.mode, 'tmux');
    assert.equal(calls.resume.length, 1);
    assert.equal(calls.resume[0].claudeSessionId, A);
    assert.equal(calls.resume[0].tmuxSession, 'work');
    assert.equal(calls.resume[0].windowName, 'タイトル');
    assert.equal(calls.resume[0].cwd, '/home/u/gh/app');
    assert.deepEqual(
      { ...calls.tmuxTabs[0] },
      {
        paneId: '%9',
        name: 'タイトル',
        cwd: '/home/u/gh/app',
        target: 'work:5.0',
        claudeSessionId: A,
        projectDir: '-home-u-gh-app',
        status: 'starting',
      },
    );
    assert.equal(calls.readonlyTabs.length, 0);
    assert.equal(calls.resumed[0].info.claudeSessionId, A);
    assert.ok(calls.changes >= 1);
  });

  it('分岐先が tmux タブでなければ tmux セッションは既定の選び方に任せる', async () => {
    const { opener, calls } = makeOpener();
    await opener.open({ forkedFromId: A, previousId: A, child: { ...child, type: 'pty', target: undefined } });
    assert.equal(calls.resume[0].tmuxSession, null);
  });

  it('起動先は分岐元の JSONL に書かれた cwd を優先する（読めなければ分岐先の cwd）', async () => {
    const seen = [];
    const { opener, calls } = makeOpener({
      sessionCwd: async (args) => {
        seen.push(args);
        return '/home/u/gh/app/.claude/worktrees/x';
      },
    });
    await opener.open({ forkedFromId: A, previousId: A, child, projectDir: 'pd' });
    assert.deepEqual(seen, [{ claudeSessionId: A, projectDir: 'pd' }]);
    assert.equal(calls.resume[0].cwd, '/home/u/gh/app/.claude/worktrees/x');
    assert.equal(calls.tmuxTabs[0].projectDir, 'pd');

    const failing = makeOpener({
      sessionCwd: async () => {
        throw new Error('ENOENT');
      },
    });
    await failing.opener.open({ forkedFromId: A, previousId: A, child, projectDir: 'pd' });
    assert.equal(failing.calls.resume[0].cwd, '/home/u/gh/app');
  });

  it('resumeEnabled が false なら tmux を触らず閲覧タブで開く', async () => {
    const { opener, calls } = makeOpener({ resumeEnabled: false });
    const result = await opener.open({ forkedFromId: A, previousId: A, child });
    assert.equal(result.mode, 'readonly');
    assert.equal(calls.resume.length, 0);
  });

  it('cwd は resolveResumeCwd を通す', async () => {
    const seen = [];
    const { opener, calls } = makeOpener({
      resolveCwd: async (args) => {
        seen.push(args);
        return { cwd: '/home/u/gh/app-root', relocated: true };
      },
    });
    await opener.open({ forkedFromId: A, previousId: A, child, projectDir: 'pd' });
    assert.deepEqual(seen, [{ cwd: '/home/u/gh/app', claudeSessionId: A, projectDir: 'pd' }]);
    assert.equal(calls.resume[0].cwd, '/home/u/gh/app-root');
  });

  it('/clear（forkedFrom が無い・元と違う）では起動しない', async () => {
    const { opener, calls } = makeOpener();
    assert.equal(await opener.open({ forkedFromId: null, previousId: A, child }), null);
    assert.equal(await opener.open({ forkedFromId: C, previousId: A, child }), null);
    assert.equal(calls.resume.length + calls.readonlyTabs.length, 0);
  });

  it('分岐元のタブが既にあれば起動しない', async () => {
    const { opener, calls } = makeOpener({ sessions: [{ id: 'r', type: 'readonly', claudeSessionId: A }] });
    assert.equal(await opener.open({ forkedFromId: A, previousId: A, child }), null);
    assert.equal(calls.resume.length + calls.readonlyTabs.length, 0);
  });

  it('分岐元がどこかで起動中なら resume せず閲覧タブで開く', async () => {
    const { opener, calls } = makeOpener({ running: [{ sessionId: A, pid: 1 }] });
    const result = await opener.open({ forkedFromId: A, previousId: A, child, projectDir: 'pd' });
    assert.equal(result.mode, 'readonly');
    assert.equal(calls.resume.length, 0);
    assert.deepEqual(calls.readonlyTabs, [
      { name: 'タイトル', cwd: '/home/u/gh/app', claudeSessionId: A, projectDir: 'pd' },
    ]);
  });

  it('起動中セッションを読めなければ resume しない（閲覧タブ）', async () => {
    const { opener, calls } = makeOpener({
      listRunning: async () => {
        throw new Error('ps failed');
      },
    });
    const result = await opener.open({ forkedFromId: A, previousId: A, child });
    assert.equal(result.mode, 'readonly');
    assert.equal(calls.resume.length, 0);
  });

  it('同じ分岐元への検知が重なっても 1 回しか起こさない', async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { opener, calls } = makeOpener({
      resume: async (args) => {
        calls.resume.push(args);
        await gate;
        const pane = { paneId: '%9', target: 'work:5.0', windowName: 'w' };
        args.onWindowCreated(pane);
        return pane;
      },
    });
    const first = opener.open({ forkedFromId: A, previousId: A, child });
    const second = opener.open({ forkedFromId: A, previousId: A, child });
    assert.equal(await second, null);
    release();
    await first;
    // 終わった後はタブがあるので開かない
    assert.equal(await opener.open({ forkedFromId: A, previousId: A, child }), null);
    assert.equal(calls.resume.length, 1);
    assert.equal(calls.tmuxTabs.length, 1);
  });

  it('window を作る前に失敗したら（tmux が無い等）閲覧タブに倒し、通知する', async () => {
    const { opener, calls } = makeOpener({
      resume: async () => {
        throw new Error('tmux: command not found');
      },
    });
    const result = await opener.open({ forkedFromId: A, previousId: A, child, projectDir: 'pd' });
    assert.equal(result.mode, 'readonly');
    assert.equal(calls.readonlyTabs.length, 1);
    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /閲覧タブで開きました/);
  });

  it('cwd を解決できなければ閲覧タブに倒す', async () => {
    const { opener, calls } = makeOpener({
      resolveCwd: async () => {
        throw new Error('cwd が見つかりません');
      },
    });
    const result = await opener.open({ forkedFromId: A, previousId: A, child });
    assert.equal(result.mode, 'readonly');
    assert.equal(calls.resume.length, 0);
  });

  it('window を作った後に失敗したらタブを failed にして閲覧タブは開かない', async () => {
    const { opener, calls } = makeOpener({
      resume: async (args) => {
        args.onWindowCreated({ paneId: '%9', target: 'work:5.0', windowName: 'w' });
        throw new Error('claude の起動を確認できませんでした');
      },
    });
    const result = await opener.open({ forkedFromId: A, previousId: A, child });
    assert.equal(result.mode, 'tmux');
    assert.equal(result.tab.status, 'failed');
    assert.equal(calls.readonlyTabs.length, 0);
    assert.equal(calls.errors.length, 1);
  });
});

describe('planReadonlyReplacements', () => {
  it('同じ claudeSessionId の tmux タブがある閲覧タブを置き換える', () => {
    const sessions = [
      { id: 't1', type: 'tmux', claudeSessionId: A },
      { id: 't2', type: 'tmux', claudeSessionId: A },
      { id: 'p1', type: 'pty', claudeSessionId: C },
      { id: 'r1', type: 'readonly', claudeSessionId: A, name: '閲覧: aaa' },
      { id: 'r2', type: 'readonly', claudeSessionId: B },
      { id: 'r3', type: 'readonly', claudeSessionId: C },
    ];
    assert.deepEqual(planReadonlyReplacements(sessions), [
      { from: 'r1', to: 't1', claudeSessionId: A, carryName: null },
    ]);
  });

  it('人が付けた名前は tmux タブが名前を持っていなければ引き継ぐ', () => {
    const sessions = [
      { id: 't1', type: 'tmux', claudeSessionId: A },
      { id: 'r1', type: 'readonly', claudeSessionId: A, name: '調査', userNamed: true },
    ];
    assert.equal(planReadonlyReplacements(sessions)[0].carryName, '調査');
    sessions[0].userNamed = true;
    assert.equal(planReadonlyReplacements(sessions)[0].carryName, null);
  });

  it('claudeSessionId の分からない tmux タブ（起動直後の新規）では置き換えない', () => {
    const sessions = [
      { id: 't1', type: 'tmux', claudeSessionId: null },
      { id: 'r1', type: 'readonly', claudeSessionId: A },
    ];
    assert.deepEqual(planReadonlyReplacements(sessions), []);
  });
});

describe('applyReadonlyReplacements', () => {
  it('閲覧タブの監視を止めて外し、人が付けた名前を tmux タブに移す', () => {
    const log = [];
    const tmux = { id: 't1', name: 'tmux: work:1.0', userNamed: false };
    applyReadonlyReplacements(
      [
        { from: 'r1', to: 't1', claudeSessionId: A, carryName: '調査' },
        { from: 'r2', to: 't2', claudeSessionId: B, carryName: null },
      ],
      {
        stopWatching: (id) => log.push(`stop:${id}`),
        removeReadonly: (id) => log.push(`remove:${id}`),
        getTmuxTab: (id) => (id === 't1' ? tmux : null),
      },
    );
    assert.deepEqual(log, ['stop:r1', 'remove:r1', 'stop:r2', 'remove:r2']);
    assert.equal(tmux.name, '調査');
    assert.equal(tmux.userNamed, true);
  });
});

describe('createReplacementLog', () => {
  it('置き換え先が残っていて置き換え元が消えたものだけ配り、上限を超えたら古いものから捨てる', () => {
    const log = createReplacementLog({ max: 2 });
    log.record([{ from: 'r1', to: 't1' }]);
    log.record([{ from: 'r2', to: 't2' }]);
    assert.deepEqual(log.list([{ id: 't1' }, { id: 't2' }]), [
      { from: 'r1', to: 't1' },
      { from: 'r2', to: 't2' },
    ]);
    assert.deepEqual(log.list([{ id: 't2' }]), [{ from: 'r2', to: 't2' }]);
    log.record([{ from: 'r3', to: 't3' }]);
    assert.deepEqual(log.list([{ id: 't1' }, { id: 't2' }, { id: 't3' }]), [
      { from: 'r2', to: 't2' },
      { from: 'r3', to: 't3' },
    ]);
  });
});

describe('クライアント側の置き換えの後始末', () => {
  const before = [
    { id: 'x', type: 'tmux', claudeSessionId: C },
    { id: 'r1', type: 'readonly', claudeSessionId: A },
    { id: 'y', type: 'readonly', claudeSessionId: B },
  ];
  const after = [
    { id: 'x', type: 'tmux', claudeSessionId: C },
    { id: 't1', type: 'tmux', claudeSessionId: A },
    { id: 'y', type: 'readonly', claudeSessionId: B },
  ];
  const replaced = [{ from: 'r1', to: 't1' }];

  it('見ていた閲覧タブが置き換えられたら tmux タブへ移る。見ていなければ変えない', () => {
    assert.equal(replacedActiveId('r1', replaced, after), 't1');
    assert.equal(replacedActiveId('y', replaced, after), null);
    assert.equal(replacedActiveId(null, replaced, after), null);
    // 置き換え先がまだ届いていなければ移らない
    assert.equal(
      replacedActiveId(
        'r1',
        replaced,
        before.filter((s) => s.id !== 'r1'),
      ),
      null,
    );
  });

  it('閉じた閲覧タブの id だけを後始末の対象にする', () => {
    assert.deepEqual(replacedTabIds(replaced, after), ['r1']);
    assert.deepEqual(replacedTabIds(replaced, before), []);
  });

  it('並びが無ければ置き換え直前の並びを保存し、tmux タブが閲覧タブの位置に出る', () => {
    // サーバーの順は tmux タブが閲覧タブより前なので、並びが無いと t1 は y より前へ動いてしまう
    const prev = [before[0], before[2], before[1]];
    const order = orderForReplacement(prev, [], replaced);
    assert.deepEqual(order, [C, B, A]);
    assert.deepEqual(
      applyTabOrder(after, order).map((s) => s.id),
      ['x', 'y', 't1'],
    );
  });

  it('閲覧タブのキーが並びに既にあれば何もしない（同じキーで同じ位置に出る）', () => {
    assert.equal(orderForReplacement(before, [B, A, C], replaced), null);
    assert.deepEqual(
      applyTabOrder(after, [B, A, C]).map((s) => s.id),
      ['y', 't1', 'x'],
    );
  });

  it('直前の一覧に閲覧タブが無ければ（接続し直した直後）並びを触らない', () => {
    assert.equal(orderForReplacement([], [], replaced), null);
  });

  it('置き換えの前後で、分岐先は同じグループの中で親（tmux タブ）の直下に入れ子のまま', () => {
    const cwd = '/home/u/gh/app';
    const beforeList = [
      { id: 'b', type: 'tmux', claudeSessionId: B, forkedFromSessionId: A, cwd },
      { id: 'r1', type: 'readonly', claudeSessionId: A, cwd },
    ];
    const afterList = [
      { id: 'b', type: 'tmux', claudeSessionId: B, forkedFromSessionId: A, cwd },
      { id: 't1', type: 'tmux', claudeSessionId: A, cwd },
    ];
    const order = orderForReplacement(beforeList, [], [{ from: 'r1', to: 't1' }]);
    const groupsBefore = buildTabGroups(applyTabOrder(beforeList, order), {});
    const groupsAfter = buildTabGroups(applyTabOrder(afterList, order), {});
    assert.deepEqual(
      flattenTabGroups(groupsBefore).map((s) => s.id),
      ['r1', 'b'],
    );
    assert.deepEqual(
      flattenTabGroups(groupsAfter).map((s) => s.id),
      ['t1', 'b'],
    );
    assert.equal(forkDepthOf(groupsAfter[0], { id: 'b' }), 1);
  });
});

describe('nestForkedTabs: 同じ claudeSessionId のタブが 2 つあるとき', () => {
  it('tmux タブを親にする（閲覧タブが先に並んでいても）', () => {
    const list = [
      { id: 'r1', type: 'readonly', claudeSessionId: A },
      { id: 't1', type: 'tmux', claudeSessionId: A },
      { id: 'b', type: 'tmux', claudeSessionId: B, forkedFromSessionId: A },
    ];
    const { sessions, depth } = nestForkedTabs(list);
    assert.deepEqual(
      sessions.map((s) => s.id),
      ['r1', 't1', 'b'],
    );
    assert.equal(depth.get('b'), 1);
    assert.equal(depth.has('r1'), false);
  });

  it('種類が同じなら先に並んでいる方を親にする', () => {
    const list = [
      { id: 'r1', type: 'readonly', claudeSessionId: A },
      { id: 'r2', type: 'readonly', claudeSessionId: A },
      { id: 'b', type: 'tmux', claudeSessionId: B, forkedFromSessionId: A },
    ];
    assert.deepEqual(
      nestForkedTabs(list).sessions.map((s) => s.id),
      ['r1', 'b', 'r2'],
    );
  });
});
