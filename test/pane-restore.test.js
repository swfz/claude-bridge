import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createPendingResumer, orderForResume, windowKeyOf } from '../server/pane-restore.js';

const PARENT = 'abcdef12-0000-4000-8000-000000000001';
const CHILD = 'c0ffee00-0000-4000-8000-000000000002';
const OTHER = 'deadbeef-0000-4000-8000-000000000003';
const SOLO = '11112222-0000-4000-8000-000000000004';

const entry = (claudeSessionId, extra = {}) => ({
  claudeSessionId,
  cwd: '/home/u/proj',
  tmuxSession: 'main',
  windowIndex: 2,
  windowName: 'work',
  tab: null,
  ...extra,
});

describe('windowKeyOf', () => {
  it('tmux セッション名と window 番号の両方があるときだけキーにする', () => {
    assert.equal(windowKeyOf(entry(PARENT)), 'main:2');
    assert.equal(windowKeyOf(entry(PARENT, { windowIndex: 0 })), 'main:0');
    assert.equal(windowKeyOf(entry(PARENT, { tmuxSession: null })), null);
    assert.equal(windowKeyOf(entry(PARENT, { windowIndex: null })), null);
    assert.equal(windowKeyOf(null), null);
  });
});

describe('orderForResume', () => {
  it('同じ window のものを最初に現れた位置にまとめ、キーが無いものは単独のまま', () => {
    const a = entry(PARENT);
    const solo = entry(SOLO, { tmuxSession: null });
    const other = entry(OTHER, { windowIndex: 3 });
    const b = entry(CHILD);
    assert.deepEqual(
      orderForResume([a, solo, other, b]).map((e) => e.claudeSessionId),
      [PARENT, CHILD, SOLO, OTHER],
    );
  });

  it('Fork の親が同じ window にいれば親を 1 本目にする（残りは元の順）', () => {
    const child = entry(CHILD, { claudeName: 'abcdef12/調査' });
    const other = entry(OTHER);
    const parent = entry(PARENT, { claudeName: '親' });
    assert.deepEqual(
      orderForResume([child, other, parent]).map((e) => e.claudeSessionId),
      [PARENT, CHILD, OTHER],
    );
  });

  it('孫がいれば一番上の親を 1 本目にする', () => {
    const grand = entry(OTHER, { claudeName: 'c0ffee00/孫' });
    const child = entry(CHILD, { claudeName: 'abcdef12/子' });
    const parent = entry(PARENT);
    assert.equal(orderForResume([grand, child, parent])[0].claudeSessionId, PARENT);
  });

  it('親が別の window にいる・規則に合わない名前なら元の順', () => {
    const child = entry(CHILD, { claudeName: 'abcdef12/調査' });
    const parent = entry(PARENT, { windowIndex: 5 });
    const other = entry(OTHER, { claudeName: 'ただの名前' });
    assert.deepEqual(
      orderForResume([child, other, parent]).map((e) => e.claudeSessionId),
      [CHILD, OTHER, PARENT],
    );
  });

  it('名前の読み口を差し替えられる', () => {
    const names = new Map([[CHILD, 'abcdef12/調査']]);
    assert.equal(
      orderForResume([entry(CHILD), entry(PARENT)], (e) => names.get(e.claudeSessionId))[0].claudeSessionId,
      PARENT,
    );
  });

  it('親子が循環しても止まる', () => {
    const a = entry(PARENT, { claudeName: 'c0ffee00/a' });
    const b = entry(CHILD, { claudeName: 'abcdef12/b' });
    assert.equal(orderForResume([a, b]).length, 2);
  });
});

// tmux 側を差し替えた resumer。calls に起こした順を記録する
function setup({ splitError = null, splitErrorAfterCreate = false, windowError = null, readRawName } = {}) {
  const calls = [];
  const opened = [];
  const resumed = [];
  let nextPane = 10;
  const deps = {
    resolveCwd: async (e) => ({ cwd: e.cwd }),
    resumeWindow: async ({ entry: e, cwd, onWindowCreated }) => {
      calls.push({ kind: 'window', sid: e.claudeSessionId, cwd, tmuxSession: e.tmuxSession, windowName: e.windowName });
      if (windowError) throw new Error(windowError);
      const pane = { paneId: `%${nextPane++}`, target: `${e.tmuxSession}:9.0`, windowName: e.windowName || 'claude' };
      onWindowCreated(pane);
      return pane;
    },
    resumeSplit: async ({ entry: e, cwd, parentPaneId, onPaneCreated }) => {
      calls.push({ kind: 'split', sid: e.claudeSessionId, cwd, parentPaneId });
      if (splitError && !splitErrorAfterCreate) throw new Error(splitError);
      const pane = { paneId: `%${nextPane++}`, target: 'main:9.1' };
      onPaneCreated(pane);
      if (splitError) throw new Error(splitError);
      return pane;
    },
    readRawName,
    openTab: (e, pane) => {
      if (!e.tab) return null;
      const tab = {
        id: e.tab.id,
        paneId: pane.paneId,
        windowName: pane.windowName,
        claudePid: null,
        status: 'starting',
      };
      opened.push(tab);
      return tab;
    },
    onResumed: (e, pane, cwd) => resumed.push({ sid: e.claudeSessionId, pane, cwd }),
    onChange: () => {},
    log: () => {},
  };
  return { resumer: createPendingResumer(deps), calls, opened, resumed, deps };
}

describe('createPendingResumer', () => {
  it('一括再開: グループの 1 本目（親）は window、残りはそのペインを割る。キーが無いものは window', async () => {
    const { resumer, calls, resumed } = setup();
    const child = entry(CHILD, { claudeName: 'abcdef12/調査' });
    const parent = entry(PARENT);
    const other = entry(OTHER);
    const solo = entry(SOLO, { windowIndex: null });
    const result = await resumer.resume([child, parent, other, solo]);
    assert.deepEqual(result, { errors: [], notices: [], fallbacks: [] });
    assert.deepEqual(
      calls.map((c) => [c.kind, c.sid, c.parentPaneId ?? null]),
      [
        ['window', PARENT, null],
        ['split', CHILD, '%10'],
        ['split', OTHER, '%10'],
        ['window', SOLO, null],
      ],
    );
    // 元の tmux セッション名・window 名で作り直す
    assert.equal(calls[0].tmuxSession, 'main');
    assert.equal(calls[0].windowName, 'work');
    // 割ったペインにも window 名を持たせる（スナップショットに残す）
    assert.equal(resumed.find((r) => r.sid === CHILD).pane.windowName, 'work');
    assert.equal(resumed.length, 4);
  });

  it('スナップショットに名前が無ければ readRawName で親を探す', async () => {
    const { resumer, calls } = setup({
      readRawName: async (e) => (e.claudeSessionId === CHILD ? 'abcdef12/調査' : null),
    });
    await resumer.resume([entry(CHILD), entry(PARENT)]);
    assert.equal(calls[0].sid, PARENT);
  });

  it('readRawName が投げても名前なしとして続ける', async () => {
    const { resumer, calls } = setup({
      readRawName: async () => {
        throw new Error('ENOENT');
      },
    });
    await resumer.resume([entry(CHILD), entry(PARENT)]);
    assert.deepEqual(
      calls.map((c) => c.kind),
      ['window', 'split'],
    );
  });

  it('割れなかったら（ペインを作る前の失敗）その 1 本は新しい window で起こし、以降はその window を割る', async () => {
    const { resumer, calls, resumed, deps } = setup();
    let failOnce = true;
    const origSplit = deps.resumeSplit;
    deps.resumeSplit = async (args) => {
      if (failOnce) {
        failOnce = false;
        calls.push({ kind: 'split', sid: args.entry.claudeSessionId, parentPaneId: args.parentPaneId });
        throw new Error('no space for new pane');
      }
      return origSplit(args);
    };
    const result = await resumer.resume([entry(PARENT), entry(CHILD), entry(OTHER)]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.fallbacks.length, 1);
    assert.match(result.fallbacks[0], /no space for new pane/);
    assert.deepEqual(
      calls.map((c) => [c.kind, c.sid, c.parentPaneId ?? null]),
      [
        ['window', PARENT, null],
        ['split', CHILD, '%10'],
        ['window', CHILD, null],
        ['split', OTHER, '%11'],
      ],
    );
    assert.equal(resumed.length, 3);
  });

  it('割れず、続く window も失敗したら errors だけに出す（新しい window で再開したとは言わない）', async () => {
    const { resumer, calls, deps } = setup({ splitError: 'no space for new pane' });
    const origWindow = deps.resumeWindow;
    let windows = 0;
    deps.resumeWindow = async (args) => {
      windows += 1;
      if (windows === 2) {
        calls.push({ kind: 'window', sid: args.entry.claudeSessionId });
        throw new Error('tmux window の作成に失敗しました');
      }
      return origWindow(args);
    };
    const result = await resumer.resume([entry(PARENT), entry(CHILD, { tab: { id: 't', name: '子' } })]);
    assert.deepEqual(
      calls.map((c) => [c.kind, c.sid]),
      [
        ['window', PARENT],
        ['split', CHILD],
        ['window', CHILD],
      ],
    );
    assert.deepEqual(result.fallbacks, []);
    assert.deepEqual(result.errors, ['子: tmux window の作成に失敗しました']);
  });

  it('ペインを作った後の失敗は window に倒さず、タブを failed にして errors に積む', async () => {
    const { resumer, calls, opened } = setup({ splitError: '起動を確認できませんでした', splitErrorAfterCreate: true });
    const result = await resumer.resume([
      entry(PARENT, { tab: { id: 'tab-p', name: '親' } }),
      entry(CHILD, { tab: { id: 'tab-c', name: '子' } }),
    ]);
    assert.deepEqual(
      calls.map((c) => c.kind),
      ['window', 'split'],
    );
    assert.equal(result.fallbacks.length, 0);
    assert.deepEqual(result.errors, ['子: 起動を確認できませんでした']);
    assert.equal(opened.find((t) => t.id === 'tab-c').status, 'failed');
    assert.equal(opened.find((t) => t.id === 'tab-p').status, 'starting');
  });

  it('1 本目の window が失敗したら次の 1 本が window を作る（残りを止めない）', async () => {
    const { resumer, calls, deps } = setup();
    const origWindow = deps.resumeWindow;
    let failOnce = true;
    deps.resumeWindow = async (args) => {
      if (failOnce) {
        failOnce = false;
        calls.push({ kind: 'window', sid: args.entry.claudeSessionId });
        throw new Error('tmux window の作成に失敗しました');
      }
      return origWindow(args);
    };
    const result = await resumer.resume([entry(PARENT, { tab: { id: 't', name: '親' } }), entry(CHILD)]);
    assert.deepEqual(result.errors, ['親: tmux window の作成に失敗しました']);
    assert.deepEqual(
      calls.map((c) => [c.kind, c.sid]),
      [
        ['window', PARENT],
        ['window', CHILD],
      ],
    );
  });

  it('cwd の解決に失敗したものは飛ばし、移した知らせは notices に返す', async () => {
    const { resumer, calls, deps } = setup();
    deps.resolveCwd = async (e) => {
      if (e.claudeSessionId === PARENT) throw new Error('cwd が見つかりません');
      return { cwd: '/moved', notice: '移しました' };
    };
    const result = await resumer.resume([entry(PARENT), entry(CHILD, { windowName: null })]);
    assert.deepEqual(result.errors, ['work: cwd が見つかりません']);
    assert.deepEqual(result.notices, ['移しました']);
    assert.deepEqual(
      calls.map((c) => [c.kind, c.cwd]),
      [['window', '/moved']],
    );
  });

  it('個別再開: 同じグループの別のペインが先に戻されて生きていれば、そのペインを割る', async () => {
    const { resumer, calls } = setup();
    await resumer.resume([entry(PARENT)]);
    assert.equal(calls[0].kind, 'window');
    const livePanes = [{ paneId: '%10', claudeSessionId: PARENT }];
    await resumer.resume([entry(CHILD)], { livePanes });
    assert.deepEqual(calls[1], { kind: 'split', sid: CHILD, cwd: '/home/u/proj', parentPaneId: '%10' });
    // メタがまだ書かれていない（claudeSessionId が分からない）ペインも、同じ paneId で claude が動いていれば割る
    await resumer.resume([entry(OTHER)], { livePanes: [{ paneId: '%11', claudeSessionId: null }] });
    assert.equal(calls[2].kind, 'split');
    assert.equal(calls[2].parentPaneId, '%11');
  });

  it('個別再開: 先に戻したペインが死んでいる・別のセッションに変わっていれば新しい window', async () => {
    const { resumer, calls } = setup();
    await resumer.resume([entry(PARENT)]);
    await resumer.resume([entry(CHILD)], { livePanes: [] });
    assert.equal(calls[1].kind, 'window');
    // %11（CHILD を戻した window）の paneId に別のセッションがいる（tmux を立て直して振り直された）
    await resumer.resume([entry(OTHER)], { livePanes: [{ paneId: '%11', claudeSessionId: SOLO }] });
    assert.equal(calls[2].kind, 'window');
    // 別の window のものは対応表を見ない
    await resumer.resume([entry(SOLO, { windowIndex: 7 })], { livePanes: [{ paneId: '%12', claudeSessionId: OTHER }] });
    assert.equal(calls[3].kind, 'window');
  });

  it('onResumed が投げても残りを続ける', async () => {
    const { resumer, calls, deps } = setup();
    deps.onResumed = () => {
      throw new Error('boom');
    };
    const result = await resumer.resume([entry(PARENT), entry(CHILD)]);
    assert.deepEqual(result.errors, []);
    assert.equal(calls.length, 2);
  });
});
