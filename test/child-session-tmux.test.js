import { describe, it, beforeEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// child_process.exec をモックする（実際の tmux には一切触れない）
const execCalls = [];
let responses = {};

function stdoutFor(cmd) {
  for (const [pattern, value] of Object.entries(responses)) {
    if (cmd.includes(pattern)) return typeof value === 'function' ? value(cmd) : value;
  }
  return '';
}

vi.mock('child_process', () => ({
  exec: (cmd, cb) => {
    execCalls.push(cmd);
    const value = stdoutFor(cmd);
    if (value instanceof Error) cb(value);
    else cb(null, { stdout: value, stderr: '' });
  },
}));

const { splitPaneAndLaunch, resumeInSplitPane } = await import('../server/tmux-session.js');
const { buildChildCommand } = await import('../server/child-session.js');
const { waitForSessionCwdById } = await import('../server/new-session.js');

const CHILD = 'c0ffee00-0000-4000-8000-000000000002';
const claudeAfterEnter = () => (execCalls.some((c) => / send-keys -t %\d+ Enter$/.test(c)) ? 'claude\n' : 'zsh\n');

describe('splitPaneAndLaunch', () => {
  beforeEach(() => {
    execCalls.length = 0;
    responses = {};
  });

  it('親のペインを割り、tiled に並べ直してから子の claude を打つ', async () => {
    const command = buildChildCommand({ worktreeName: 'fork-abcdef12-x', name: "abcdef12/it's", sessionId: CHILD });
    responses = {
      'split-window': '%12\tmain:2.3\n',
      'capture-pane': () => command,
      'display-message': claudeAfterEnter,
    };
    const created = [];
    const pane = await splitPaneAndLaunch({
      parentPaneId: '%3',
      cwd: '/home/u/my repo',
      command,
      onPaneCreated: (p) => created.push({ ...p, callsSoFar: execCalls.length }),
    });
    assert.deepEqual(pane, { paneId: '%12', target: 'main:2.3' });

    const split = execCalls.find((c) => c.includes('split-window'));
    assert.ok(split.startsWith('tmux split-window -d -t %3'));
    // cwd はシングルクォートでエスケープされる
    assert.ok(split.includes("-c '/home/u/my repo'"));
    assert.ok(split.includes("-P -F '#{pane_id}"));
    // window は作らない
    assert.ok(!execCalls.some((c) => c.includes('new-window') || c.includes('new-session')));
    // 割った後に親の window を tiled に並べ直す
    const layoutIdx = execCalls.indexOf('tmux select-layout -t %3 tiled');
    assert.ok(layoutIdx > execCalls.indexOf(split));
    // ペインができた時点で（コマンドを打つ前に）知らせる
    assert.equal(created.length, 1);
    assert.equal(created[0].paneId, '%12');
    assert.ok(created[0].callsSoFar <= layoutIdx + 1);
    // コマンド全体をもう一度シングルクォートで包んで send-keys -l で打つ（二重のエスケープ）
    const sendKeys = execCalls.find((c) => c.includes('send-keys -t %12 -l'));
    assert.ok(sendKeys.includes("'\\''-w'\\''"));
    assert.ok(execCalls.includes('tmux send-keys -t %12 Enter'));
  });

  it('不正な親の paneId はシェルに渡す前に断る', async () => {
    await assert.rejects(
      splitPaneAndLaunch({ parentPaneId: '%3; rm -rf ~', cwd: '/x', command: 'claude' }),
      /Invalid paneId|paneId/,
    );
    assert.equal(execCalls.length, 0);
  });

  it('割れなければ分かる文言で throw し、ペインは作らない', async () => {
    responses = { 'split-window': new Error('no space for new pane') };
    const created = [];
    await assert.rejects(
      splitPaneAndLaunch({ parentPaneId: '%3', cwd: '/x', command: 'claude', onPaneCreated: (p) => created.push(p) }),
      /ペインを割れませんでした: no space/,
    );
    assert.equal(created.length, 0);
    assert.ok(!execCalls.some((c) => c.includes('select-layout')));
  });

  it('tmux が無ければその旨を返す', async () => {
    responses = { 'split-window': new Error('/bin/sh: 1: tmux: not found') };
    await assert.rejects(
      splitPaneAndLaunch({ parentPaneId: '%3', command: 'claude' }),
      /tmux コマンドが見つかりません/,
    );
  });

  it('並べ直しに失敗しても起動は続ける', async () => {
    responses = {
      'split-window': '%12\tmain:2.3\n',
      'select-layout': new Error('layout failed'),
      'capture-pane': () => 'claude',
      'display-message': claudeAfterEnter,
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pane = await splitPaneAndLaunch({ parentPaneId: '%3', command: 'claude' });
    errorSpy.mockRestore();
    assert.equal(pane.paneId, '%12');
    // cwd が無ければ -c を付けない
    assert.ok(!execCalls.find((c) => c.includes('split-window')).includes(' -c '));
  });
});

describe('resumeInSplitPane（再起動後の復元で同じ window に戻す）', () => {
  beforeEach(() => {
    execCalls.length = 0;
    responses = {};
  });

  it('戻したペインを割って claude --resume <id> を打ち、tiled に並べ直す', async () => {
    responses = {
      'split-window': '%21\tmain:4.1\n',
      'capture-pane': () => `claude --resume ${CHILD}`,
      'display-message': claudeAfterEnter,
    };
    const created = [];
    const pane = await resumeInSplitPane({
      claudeSessionId: CHILD,
      parentPaneId: '%20',
      cwd: "/home/u/it's",
      onPaneCreated: (p) => created.push(p),
    });
    assert.deepEqual(pane, { paneId: '%21', target: 'main:4.1' });
    assert.deepEqual(created, [{ paneId: '%21', target: 'main:4.1' }]);
    const split = execCalls.find((c) => c.includes('split-window'));
    assert.ok(split.startsWith('tmux split-window -d -t %20'));
    assert.ok(split.includes("-c '/home/u/it'\\''s'"));
    assert.ok(execCalls.includes('tmux select-layout -t %20 tiled'));
    assert.ok(
      execCalls.some((c) => c.startsWith('tmux send-keys -t %21 -l') && c.includes(`claude --resume ${CHILD}`)),
    );
    assert.ok(!execCalls.some((c) => c.includes('new-window')));
  });

  it('不正なセッション ID・paneId はシェルに渡す前に断る', async () => {
    await assert.rejects(
      resumeInSplitPane({ claudeSessionId: 'x; rm -rf ~', parentPaneId: '%20' }),
      /Invalid claudeSessionId/,
    );
    await assert.rejects(resumeInSplitPane({ claudeSessionId: CHILD, parentPaneId: '%20;ls' }), /paneId/);
    assert.equal(execCalls.length, 0);
  });

  it('割れなければペインを作る前に throw する（呼び出し側が新しい window に倒せる）', async () => {
    responses = { 'split-window': new Error('no space for new pane') };
    const created = [];
    await assert.rejects(
      resumeInSplitPane({ claudeSessionId: CHILD, parentPaneId: '%20', onPaneCreated: (p) => created.push(p) }),
      /ペインを割れませんでした: no space/,
    );
    assert.equal(created.length, 0);
  });
});

describe('waitForSessionCwdById の worktreeName', () => {
  it('指定した名前の worktree に移るまで待つ（親の worktree の cwd では返さない）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-child-wait-'));
    const file = join(dir, '100.json');
    // 起動直後は親の worktree（/.claude/worktrees/ を含む）の cwd で書かれ得る
    await writeFile(file, JSON.stringify({ pid: 100, sessionId: CHILD, cwd: '/repo/.claude/worktrees/parent' }));
    const pending = waitForSessionCwdById(CHILD, { dir, worktreeName: 'fork-x', timeoutMs: 2000, intervalMs: 20 });
    await new Promise((r) => setTimeout(r, 80));
    await writeFile(file, JSON.stringify({ pid: 100, sessionId: CHILD, cwd: '/repo/.claude/worktrees/fork-x/' }));
    assert.equal(await pending, '/repo/.claude/worktrees/fork-x/');
  });

  it('名前を渡さなければ従来どおり worktree のどれかで返す', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-child-wait-'));
    await writeFile(
      join(dir, '100.json'),
      JSON.stringify({ pid: 100, sessionId: CHILD, cwd: '/repo/.claude/worktrees/parent' }),
    );
    assert.equal(
      await waitForSessionCwdById(CHILD, { dir, timeoutMs: 500, intervalMs: 20 }),
      '/repo/.claude/worktrees/parent',
    );
  });

  it('時間内に移らなければ null', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-child-wait-'));
    await writeFile(join(dir, '100.json'), JSON.stringify({ pid: 100, sessionId: CHILD, cwd: '/repo' }));
    assert.equal(
      await waitForSessionCwdById(CHILD, { dir, worktreeName: 'fork-x', timeoutMs: 100, intervalMs: 20 }),
      null,
    );
  });
});
