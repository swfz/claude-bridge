import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  CHILD_TITLE_MAX,
  displaySessionName,
  parseChildName,
  resolveChildParents,
  sanitizeChildTitle,
  seedJsonlClaudeName,
} from '../server/child-name.js';
import {
  buildChildCommand,
  childSessionName,
  childWorktreeName,
  createChildSessionSpawner,
} from '../server/child-session.js';

const PARENT = 'abcdef12-0000-4000-8000-000000000001';
const OTHER = 'abcdef12-0000-4000-8000-000000000099';
const CHILD = 'c0ffee00-0000-4000-8000-000000000002';

describe('parseChildName / displaySessionName', () => {
  it('`<16 進 8 文字>/<タイトル>` を分解する', () => {
    assert.deepEqual(parseChildName('abcdef12/子のタイトル'), { parentPrefix: 'abcdef12', title: '子のタイトル' });
    // タイトルに `/` を含んでもよい（最初の 1 つで切る）
    assert.deepEqual(parseChildName('abcdef12/a/b'), { parentPrefix: 'abcdef12', title: 'a/b' });
    // 前後の空白は除く
    assert.deepEqual(parseChildName('  abcdef12/ 子 '), { parentPrefix: 'abcdef12', title: '子' });
  });

  it('規則に合わないものは null', () => {
    for (const name of [
      null,
      undefined,
      3,
      '',
      'ふつうの名前',
      'abcdef1/短い',
      'ABCDEF12/大文字',
      'abcdefgh/16進でない',
      'abcdef123/9文字',
      'abcdef12/',
      'abcdef12/   ',
      'xabcdef12/前に何か',
    ]) {
      assert.equal(parseChildName(name), null, String(name));
    }
  });

  it('表示用は子タイトルだけにし、合わなければそのまま返す', () => {
    assert.equal(displaySessionName('abcdef12/子のタイトル'), '子のタイトル');
    assert.equal(displaySessionName('ふつうの名前'), 'ふつうの名前');
    assert.equal(displaySessionName(''), '');
    assert.equal(displaySessionName(null), null);
  });
});

describe('sanitizeChildTitle', () => {
  it('改行・タブを空白に潰し、前後の空白を除く', () => {
    assert.equal(sanitizeChildTitle('  一行目\n二行目\t三  '), '一行目 二行目 三');
    assert.equal(sanitizeChildTitle('a\r\n\r\nb'), 'a b');
  });

  it('長さを切る', () => {
    assert.equal(sanitizeChildTitle('あ'.repeat(CHILD_TITLE_MAX + 20)).length, CHILD_TITLE_MAX);
  });

  it('空・文字列でなければ null', () => {
    assert.equal(sanitizeChildTitle(''), null);
    assert.equal(sanitizeChildTitle(' \n\t '), null);
    assert.equal(sanitizeChildTitle(undefined), null);
    assert.equal(sanitizeChildTitle(5), null);
  });
});

describe('resolveChildParents', () => {
  const names = new Map();
  const rawNameOf = (s) => names.get(s.id) || null;
  const tab = (id, claudeSessionId, extra = {}) => ({ id, claudeSessionId, ...extra });

  it('接頭辞が 1 件に当たれば childOfSessionId に完全な ID を付ける', () => {
    names.clear();
    names.set('c', 'abcdef12/子');
    const sessions = [tab('p', PARENT), tab('c', CHILD)];
    const out = resolveChildParents(sessions, rawNameOf);
    assert.equal(out[1].childOfSessionId, PARENT);
    // 親は触らない（同じ参照）
    assert.equal(out[0], sessions[0]);
  });

  it('0 件なら付けない', () => {
    names.clear();
    names.set('c', '12345678/子');
    const out = resolveChildParents([tab('p', PARENT), tab('c', CHILD)], rawNameOf);
    assert.equal(out[1].childOfSessionId, undefined);
  });

  it('複数件なら付けない（どれが親か決められない）', () => {
    names.clear();
    names.set('c', 'abcdef12/子');
    const out = resolveChildParents([tab('p', PARENT), tab('q', OTHER), tab('c', CHILD)], rawNameOf);
    assert.equal(out[2].childOfSessionId, undefined);
  });

  it('同じ claudeSessionId のタブが 2 つあっても 1 件と数える（閲覧タブを tmux タブに置き換える途中）', () => {
    names.clear();
    names.set('c', 'abcdef12/子');
    const out = resolveChildParents(
      [tab('p1', PARENT, { type: 'readonly' }), tab('p2', PARENT, { type: 'tmux' }), tab('c', CHILD)],
      rawNameOf,
    );
    assert.equal(out[2].childOfSessionId, PARENT);
  });

  it('自分自身は親にしない', () => {
    names.clear();
    names.set('c', 'abcdef12/自分');
    const out = resolveChildParents([tab('c', PARENT)], rawNameOf);
    assert.equal(out[0].childOfSessionId, undefined);
  });

  it('/branch の forkedFromSessionId があればそちらを優先し、childOfSessionId は付けない', () => {
    names.clear();
    names.set('c', 'abcdef12/子');
    const forked = tab('c', CHILD, { forkedFromSessionId: OTHER });
    const out = resolveChildParents([tab('p', PARENT), forked], rawNameOf);
    assert.equal(out[1], forked);
    assert.equal(out[1].childOfSessionId, undefined);
  });

  it('閲覧タブを tmux タブに置き換えた直後（tmux タブが名前を持たない）は、同じ ID の閲覧タブの名前で親を解決する', () => {
    names.clear();
    names.set('c-view', 'abcdef12/子');
    const out = resolveChildParents(
      [tab('p', PARENT), tab('c-view', CHILD, { type: 'readonly' }), tab('c-tmux', CHILD, { type: 'tmux' })],
      rawNameOf,
    );
    assert.equal(out[1].childOfSessionId, PARENT);
    assert.equal(out[2].childOfSessionId, PARENT);
  });

  it('自分の名前があればそちらを使う（同じ ID の別タブの名前で上書きしない）', () => {
    names.clear();
    names.set('c1', 'abcdef12/子');
    names.set('c2', '付け直した');
    const out = resolveChildParents([tab('p', PARENT), tab('c1', CHILD), tab('c2', CHILD)], rawNameOf);
    assert.equal(out[1].childOfSessionId, PARENT);
    assert.equal(out[2].childOfSessionId, undefined);
  });

  it('名前が無い・規則に合わないタブはそのまま', () => {
    names.clear();
    names.set('c', '普通の名前');
    const sessions = [tab('p', PARENT), tab('c', CHILD), tab('x', null)];
    assert.deepEqual(resolveChildParents(sessions, rawNameOf), sessions);
    assert.deepEqual(resolveChildParents(null, rawNameOf), []);
  });
});

describe('seedJsonlClaudeName（再起動で復元した直後のタブ）', () => {
  it('JSONL の custom-title（剥がす前の名前）を入れ、それで親を解決できる', async () => {
    const child = { id: 'c' };
    const reads = [];
    const readTitle = async (file) => {
      reads.push(file);
      return { title: '子', customTitle: '子', rawCustomTitle: 'abcdef12/子' };
    };
    assert.equal(await seedJsonlClaudeName(child, '/p/c.jsonl', readTitle), true);
    assert.equal(child.jsonlClaudeName, 'abcdef12/子');
    assert.deepEqual(reads, ['/p/c.jsonl']);
    const out = resolveChildParents(
      [
        { id: 'p', claudeSessionId: PARENT },
        { id: 'c', claudeSessionId: CHILD },
      ],
      (s) => (s.id === 'c' ? child.claudeName || child.jsonlClaudeName : null),
    );
    assert.equal(out[1].childOfSessionId, PARENT);
  });

  it('既に名前を持つ・パスが無い・読めない・custom-title が無いときは入れない', async () => {
    const readTitle = async () => ({ rawCustomTitle: 'abcdef12/子' });
    assert.equal(await seedJsonlClaudeName({ claudeName: 'x' }, '/f', readTitle), false);
    assert.equal(await seedJsonlClaudeName({ jsonlClaudeName: 'x' }, '/f', readTitle), false);
    assert.equal(await seedJsonlClaudeName({}, null, readTitle), false);
    assert.equal(await seedJsonlClaudeName(null, '/f', readTitle), false);
    const s = {};
    assert.equal(await seedJsonlClaudeName(s, '/f', async () => null), false);
    assert.equal(await seedJsonlClaudeName(s, '/f', async () => ({ rawCustomTitle: '' })), false);
    assert.equal(
      await seedJsonlClaudeName(s, '/f', async () => {
        throw new Error('ENOENT');
      }),
      false,
    );
    assert.equal(s.jsonlClaudeName, undefined);
  });

  it('読んでいる間にステータスファイルの名前が入っていたら上書きしない', async () => {
    const s = {};
    const readTitle = async () => {
      s.claudeName = '新しい名前';
      return { rawCustomTitle: 'abcdef12/古い' };
    };
    assert.equal(await seedJsonlClaudeName(s, '/f', readTitle), false);
    assert.equal(s.jsonlClaudeName, undefined);
  });
});

describe('子セッションのコマンド', () => {
  it('Claude 側の名前は親の先頭 8 文字と子タイトル', () => {
    assert.equal(childSessionName(PARENT, '子のタイトル'), 'abcdef12/子のタイトル');
  });

  it('worktree 名は fork-<親8>-<base36 の時刻>', () => {
    assert.equal(childWorktreeName(PARENT, 1_700_000_000_000), `fork-abcdef12-${(1_700_000_000_000).toString(36)}`);
    assert.throws(() => childWorktreeName('ab/../x', 1), /worktree 名が不正/);
  });

  it("各値をシングルクォートでエスケープして 1 行にする（タイトルの `'` や `$()` も字面どおり）", () => {
    const command = buildChildCommand({
      worktreeName: 'fork-abcdef12-abc',
      name: "abcdef12/it's $(rm -rf ~)",
      sessionId: CHILD,
    });
    assert.equal(
      command,
      `claude '-w' 'fork-abcdef12-abc' '-n' 'abcdef12/it'\\''s $(rm -rf ~)' '--session-id' '${CHILD}'`,
    );
  });

  it('不正な worktree 名・sessionId は throw', () => {
    assert.throws(() => buildChildCommand({ worktreeName: 'a b', name: 'x', sessionId: CHILD }), /worktree 名/);
    assert.throws(() => buildChildCommand({ worktreeName: '', name: 'x', sessionId: CHILD }), /worktree 名/);
    assert.throws(() => buildChildCommand({ worktreeName: 'ok', name: 'x', sessionId: 'a;b' }), /sessionId/);
  });
});

describe('createChildSessionSpawner', () => {
  function setup(overrides = {}) {
    const calls = { split: [], open: [], rewatch: [], notify: [], change: 0 };
    let current = true;
    const deps = {
      getParent: (tabId) =>
        tabId === 'parent'
          ? { paneId: '%3', cwd: '/repo/.claude/wt/p', claudeSessionId: PARENT, projectDir: 'pd' }
          : null,
      resolveCwd: async ({ cwd }) => ({ cwd }),
      isGitRepo: async () => true,
      splitPane: async (args) => {
        calls.split.push(args);
        args.onPaneCreated({ paneId: '%9', target: 's:1.2' });
        return { paneId: '%9', target: 's:1.2' };
      },
      openTab: (args) => {
        calls.open.push(args);
        return { id: 'child-tab', claudePid: null, status: 'starting', cwd: args.cwd };
      },
      waitForCwd: async () => '/repo/.claude/worktrees/fork-x',
      rewatch: (tab, cwd, sessionId) => calls.rewatch.push({ tab, cwd, sessionId }),
      isCurrent: () => current,
      onChange: () => {
        calls.change += 1;
      },
      log: () => {},
      uuid: () => CHILD,
      now: () => 1_700_000_000_000,
      ...overrides,
    };
    const spawner = createChildSessionSpawner(deps);
    const spawn = (args) => spawner.spawn(args, { notify: (m) => calls.notify.push(m) });
    return { spawn, calls, setCurrent: (v) => (current = v) };
  }

  it('親のペインを割って子を起こし、worktree に移ったら監視を張り直す', async () => {
    const { spawn, calls } = setup();
    const result = await spawn({ parentTabId: 'parent', title: ' 子の\nタイトル ' });
    assert.equal(result.ok, true);
    assert.equal(calls.split.length, 1);
    assert.equal(calls.split[0].parentPaneId, '%3');
    assert.equal(calls.split[0].cwd, '/repo/.claude/wt/p');
    const wt = `fork-abcdef12-${(1_700_000_000_000).toString(36)}`;
    assert.equal(calls.split[0].command, `claude '-w' '${wt}' '-n' 'abcdef12/子の タイトル' '--session-id' '${CHILD}'`);
    // タブは表示用のタイトル（ID なし）と、親の解決用の生の名前を持つ
    assert.deepEqual(calls.open[0], {
      paneId: '%9',
      target: 's:1.2',
      cwd: '/repo/.claude/wt/p',
      title: '子の タイトル',
      rawName: 'abcdef12/子の タイトル',
      claudeSessionId: CHILD,
    });
    assert.deepEqual(calls.rewatch[0].cwd, '/repo/.claude/worktrees/fork-x');
    assert.equal(calls.rewatch[0].sessionId, CHILD);
    assert.equal(result.tab.cwd, '/repo/.claude/worktrees/fork-x');
    assert.equal(calls.notify.length, 0);
  });

  it('タイトルが空・親が tmux タブでない・親の ID が分からないときは起こさない', async () => {
    let s = setup();
    assert.equal((await s.spawn({ parentTabId: 'parent', title: ' \n ' })).ok, false);
    assert.match(s.calls.notify[0], /タイトル/);
    s = setup();
    assert.equal((await s.spawn({ parentTabId: 'nope', title: 'x' })).ok, false);
    assert.match(s.calls.notify[0], /tmux のタブだけ/);
    s = setup({ getParent: () => ({ paneId: '%3; rm', cwd: '/r', claudeSessionId: PARENT }) });
    assert.equal((await s.spawn({ parentTabId: 'parent', title: 'x' })).ok, false);
    s = setup({ getParent: () => ({ paneId: '%3', cwd: '/r', claudeSessionId: null }) });
    assert.equal((await s.spawn({ parentTabId: 'parent', title: 'x' })).ok, false);
    assert.match(s.calls.notify[0], /セッション ID/);
    s = setup({ getParent: () => ({ paneId: '%3', cwd: '/r', claudeSessionId: 'ZZZZZZZZ-x' }) });
    assert.equal((await s.spawn({ parentTabId: 'parent', title: 'x' })).ok, false);
    s = setup({ getParent: () => ({ paneId: '%3', cwd: null, claudeSessionId: PARENT }) });
    assert.equal((await s.spawn({ parentTabId: 'parent', title: 'x' })).ok, false);
    assert.match(s.calls.notify[0], /作業ディレクトリ/);
    assert.equal(s.calls.split.length, 0);
  });

  it('cwd を解決できない・git 管理外なら起こさない', async () => {
    let s = setup({
      resolveCwd: async () => {
        throw new Error('作業ディレクトリが見つかりません');
      },
    });
    assert.equal((await s.spawn({ parentTabId: 'parent', title: 'x' })).ok, false);
    assert.match(s.calls.notify[0], /見つかりません/);
    s = setup({ isGitRepo: async () => false });
    assert.equal((await s.spawn({ parentTabId: 'parent', title: 'x' })).ok, false);
    assert.match(s.calls.notify[0], /git 管理下/);
    assert.equal(s.calls.split.length, 0);
  });

  it('ペインを割れなければタブを開かずに知らせる', async () => {
    const s = setup({
      splitPane: async () => {
        throw new Error('no space for new pane');
      },
    });
    const result = await s.spawn({ parentTabId: 'parent', title: 'x' });
    assert.equal(result.ok, false);
    assert.equal(s.calls.open.length, 0);
    assert.match(s.calls.notify[0], /no space/);
  });

  it('ペインを作った後の失敗はタブを failed にする', async () => {
    const s = setup({
      splitPane: async (args) => {
        args.onPaneCreated({ paneId: '%9', target: 's:1.2' });
        throw new Error('コマンドの起動を確認できませんでした');
      },
    });
    const result = await s.spawn({ parentTabId: 'parent', title: 'x' });
    assert.equal(result.ok, false);
    assert.equal(result.tab.status, 'failed');
  });

  it('worktree に移ったことを確かめられなければ（-w が即終了した等）failed にして知らせる', async () => {
    const s = setup({ waitForCwd: async () => null });
    const result = await s.spawn({ parentTabId: 'parent', title: '子' });
    assert.equal(result.ok, false);
    assert.equal(result.tab.status, 'failed');
    assert.match(s.calls.notify[0], /起動を確認できませんでした/);
    assert.equal(s.calls.rewatch.length, 0);
  });

  it('待っている間にタブを閉じたら何もしない', async () => {
    const s = setup();
    s.setCurrent(false);
    const result = await s.spawn({ parentTabId: 'parent', title: '子' });
    assert.equal(result.ok, true);
    assert.equal(s.calls.rewatch.length, 0);
    assert.equal(s.calls.notify.length, 0);
  });
});
