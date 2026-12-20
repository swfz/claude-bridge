import { afterAll, afterEach, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createForkParentCache, readForkParent, shouldOpenForkParent } from '../server/fork-parent.js';
import {
  buildTabGroups,
  flattenTabGroups,
  forkDepthOf,
  nestForkedTabs,
  shownTabGroups,
  visibleTabsOf,
} from '../client/src/utils/tabGroups.js';
import { applyTabOrder, moveTab } from '../client/src/utils/tabOrder.js';
import {
  carryGroupAssign,
  carryMark,
  FORK_INHERITED_KEY,
  loadForkInherited,
  pendingChildInheritances,
  pendingForkInheritances,
  saveForkInherited,
} from '../client/src/utils/sessionSwitch.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const D = 'dddddddd-0000-4000-8000-000000000004';

const tab = (id, claudeSessionId, forkedFromSessionId, cwd = '/home/u/gh/app') => ({
  id,
  cwd,
  claudeSessionId,
  ...(forkedFromSessionId ? { forkedFromSessionId } : {}),
});
const ids = (list) => list.map((s) => s.id);
const empty = { groups: [], assign: {}, collapsed: [], colors: {} };

describe('nestForkedTabs', () => {
  it('分岐先を分岐元の直後に並べ、一段字下げする', () => {
    const list = [tab('a', A), tab('x', D), tab('b', B, A)];
    const { sessions, depth } = nestForkedTabs(list);
    assert.deepEqual(ids(sessions), ['a', 'b', 'x']);
    assert.equal(depth.get('b'), 1);
    assert.equal(depth.has('a'), false);
    assert.equal(depth.has('x'), false);
  });

  it('同じ親の子どうしは渡された順のまま', () => {
    const { sessions } = nestForkedTabs([tab('c', C, A), tab('a', A), tab('b', B, A)]);
    assert.deepEqual(ids(sessions), ['a', 'c', 'b']);
  });

  it('深さは 2 段までで、それより深いものは 2 段目に揃える', () => {
    const E = 'eeeeeeee-0000-4000-8000-000000000005';
    const list = [tab('e', E, D), tab('d', D, C), tab('c', C, B), tab('b', B, A), tab('a', A)];
    const { sessions, depth } = nestForkedTabs(list);
    assert.deepEqual(ids(sessions), ['a', 'b', 'c', 'd', 'e']);
    assert.deepEqual([depth.get('b'), depth.get('c'), depth.get('d'), depth.get('e')], [1, 2, 2, 2]);
  });

  it('親のタブが無ければ子は普通のタブ、孫は一段上がる', () => {
    const list = [tab('x', D), tab('b', B, A), tab('c', C, B)];
    const { sessions, depth } = nestForkedTabs(list);
    assert.deepEqual(ids(sessions), ['x', 'b', 'c']);
    assert.equal(depth.has('b'), false);
    assert.equal(depth.get('c'), 1);
  });

  it('自分自身を親に持つ・輪になったものでも落ちず、全タブを 1 回ずつ返す', () => {
    const list = [tab('a', A, B), tab('b', B, A), tab('s', C, C)];
    const { sessions } = nestForkedTabs(list);
    assert.deepEqual(ids(sessions).sort(), ['a', 'b', 's']);
  });
});

describe('サイドバーの Fork の子（childOfSessionId）', () => {
  const child = (id, claudeSessionId, childOfSessionId) => ({ ...tab(id, claudeSessionId), childOfSessionId });

  it('名前の規則で親を示した子も親の直下に入れ子にする', () => {
    const list = [tab('a', A), tab('x', D), child('b', B, A)];
    const { sessions, depth } = nestForkedTabs(list);
    assert.deepEqual(ids(sessions), ['a', 'b', 'x']);
    assert.equal(depth.get('b'), 1);
  });

  it('/branch の子と Fork の子が混ざっても同じ親の下に並ぶ', () => {
    const list = [child('c', C, A), tab('a', A), tab('b', B, A)];
    const { sessions, depth } = nestForkedTabs(list);
    assert.deepEqual(ids(sessions), ['a', 'c', 'b']);
    assert.deepEqual([depth.get('b'), depth.get('c')], [1, 1]);
  });

  it('子の Star・センシティブは引き継がず（pendingForkInheritances に出ない）、グループの割り当てだけ引き継ぐ', () => {
    const sessions = [tab('a', A), child('b', B, A)];
    // Star・センシティブの引き継ぎは forkedFromSessionId だけを見る
    assert.deepEqual(pendingForkInheritances(sessions, new Set()), []);
    const pairs = pendingChildInheritances(sessions, new Set());
    assert.deepEqual(pairs, [{ from: A, to: B }]);
    const state = { ...empty, groups: [{ id: 'm', name: 'M' }], assign: { [A]: 'g:m' } };
    const next = pairs.reduce((st, { from, to }) => carryGroupAssign(st, from, to), state);
    assert.deepEqual(next.assign, { [A]: 'g:m', [B]: 'g:m' });
    // 割り当てを引き継いだので、親が手動グループにいても子は同じグループで入れ子になる
    const groups = buildTabGroups(sessions, next);
    const manual = groups.find((g) => g.key === 'g:m');
    assert.deepEqual(ids(manual.sessions), ['a', 'b']);
    assert.equal(forkDepthOf(manual, manual.sessions[1]), 1);
    // 引き継ぎ済みなら返さない
    assert.deepEqual(pendingChildInheritances(sessions, new Set([B])), []);
  });
});

describe('buildTabGroups の入れ子', () => {
  it('同じグループの中で入れ子にし、表示順（orderedSessions）も一致する', () => {
    const list = [tab('a', A), tab('x', D), tab('b', B, A)];
    const groups = buildTabGroups(list, empty);
    assert.deepEqual(ids(flattenTabGroups(groups)), ['a', 'b', 'x']);
    assert.equal(forkDepthOf(groups[0], list[2]), 1);
    assert.equal(forkDepthOf(groups[0], list[0]), 0);
  });

  it('親と子が別のグループなら入れ子にしない', () => {
    const state = { ...empty, groups: [{ id: 'm', name: 'M' }], assign: { [B]: 'g:m' } };
    const groups = buildTabGroups([tab('a', A), tab('b', B, A)], state);
    const manual = groups.find((g) => g.key === 'g:m');
    assert.deepEqual(ids(manual.sessions), ['b']);
    assert.equal(forkDepthOf(manual, manual.sessions[0]), 0);
  });

  it('親を D&D で動かすと子もついて動く', () => {
    const list = [tab('x', D), tab('a', A), tab('b', B, A)];
    const ordered = flattenTabGroups(buildTabGroups(list, empty));
    assert.deepEqual(ids(ordered), ['x', 'a', 'b']);
    // a を x の前へ
    const order = moveTab(ordered, 'a', 'x');
    const after = flattenTabGroups(buildTabGroups(applyTabOrder(list, order), empty));
    assert.deepEqual(ids(after), ['a', 'b', 'x']);
  });

  it('共有モードで親を隠したら子は普通のタブとして出す', () => {
    const groups = buildTabGroups([tab('a', A), tab('b', B, A)], empty);
    const shown = shownTabGroups(groups, (s) => s.id === 'a');
    assert.deepEqual(ids(shown[0].sessions), ['b']);
    assert.equal(forkDepthOf(shown[0], shown[0].sessions[0]), 0);
  });

  it('畳んだグループでも表示中のタブは残る（深さは描画側で 0 にする）', () => {
    const groups = buildTabGroups([tab('a', A), tab('b', B, A)], { ...empty, collapsed: ['p:gh/app'] });
    assert.deepEqual(ids(visibleTabsOf(groups[0], 'b')), ['b']);
  });
});

describe('分岐先への引き継ぎ（クライアント）', () => {
  it('carryGroupAssign: A の手動の割り当てを B にも付ける', () => {
    const st = { ...empty, assign: { [A]: 'g:m' } };
    assert.deepEqual(carryGroupAssign(st, A, B).assign, { [A]: 'g:m', [B]: 'g:m' });
  });

  it('carryGroupAssign: A に割り当てが無い・B に既にあるなら同じ参照', () => {
    const st = { ...empty, assign: { [A]: 'g:m', [C]: 'g:n' } };
    assert.equal(carryGroupAssign(empty, A, B), empty);
    assert.equal(carryGroupAssign(st, A, C), st);
    assert.equal(carryGroupAssign(st, A, A), st);
  });

  it('pendingForkInheritances: 引き継ぎ済みの子は返さない', () => {
    const sessions = [tab('a', A), tab('b', B, A), tab('c', C, A), tab('n', null, A)];
    assert.deepEqual(pendingForkInheritances(sessions, new Set([C])), [{ from: A, to: B }]);
    assert.deepEqual(pendingForkInheritances(sessions, new Set([B, C])), []);
  });

  it('pendingForkInheritances: 子が親より先に並んでいても親から先に返し、続けて当てると孫まで届く', () => {
    const sessions = [tab('c', C, B), tab('b', B, A), tab('a', A)];
    const pairs = pendingForkInheritances(sessions, new Set());
    assert.deepEqual(pairs, [
      { from: A, to: B },
      { from: B, to: C },
    ]);
    const marks = pairs.reduce((list, { from, to }) => carryMark(list, from, to), [A]);
    assert.deepEqual(marks, [A, B, C]);
  });

  describe('引き継ぎ済みの保存', () => {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    afterEach(() => store.clear());

    it('保存して読み直せ、壊れた値は空として読む', () => {
      saveForkInherited(new Set([A, B]));
      assert.deepEqual([...loadForkInherited()], [A, B]);
      store.set(FORK_INHERITED_KEY, '{');
      assert.equal(loadForkInherited().size, 0);
    });

    it('上限を超えたら古いものから捨てる', () => {
      saveForkInherited(new Set(Array.from({ length: 510 }, (_, i) => `id-${i}`)));
      const loaded = [...loadForkInherited()];
      assert.equal(loaded.length, 500);
      assert.equal(loaded[0], 'id-10');
    });
  });
});

describe('分岐元の読み取り（サーバー）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-fork-parent-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const line = (o) => `${JSON.stringify(o)}\n`;
  const head = line({ type: 'session-owner' }) + line({ type: 'api-request-route' });

  it('最初の forkedFrom を持つレコードから親を取る', async () => {
    const f = join(dir, 'fork.jsonl');
    writeFileSync(
      f,
      head +
        line({ type: 'user', uuid: 'u1', forkedFrom: { sessionId: A, messageUuid: 'u1' } }) +
        line({ type: 'assistant', uuid: 'u2', forkedFrom: { sessionId: C, messageUuid: 'u2' } }),
    );
    assert.deepEqual(await readForkParent(f), { parent: A, settled: true });
  });

  it('最初の会話レコードに forkedFrom が無ければ分岐ではないと確定する', async () => {
    const f = join(dir, 'plain.jsonl');
    writeFileSync(f, head + line({ type: 'user', uuid: 'u1' }));
    assert.deepEqual(await readForkParent(f), { parent: null, settled: true });
  });

  it('会話レコードがまだ無ければ確定しない。上限の行数を読み切ったら確定する', async () => {
    const f = join(dir, 'empty.jsonl');
    writeFileSync(f, head);
    assert.deepEqual(await readForkParent(f), { parent: null, settled: false });
    assert.deepEqual(await readForkParent(f, { maxLines: 2 }), { parent: null, settled: true });
  });

  it('forkedFrom.sessionId の形が違えば親にしない', async () => {
    const f = join(dir, 'bad.jsonl');
    writeFileSync(f, head + line({ type: 'user', forkedFrom: { sessionId: '../x' } }));
    assert.deepEqual(await readForkParent(f), { parent: null, settled: true });
  });

  it('キャッシュ: 確定したら読み直さず、未確定は mtime と大きさが変わったときだけ読み直す', async () => {
    const f = join(dir, 'grow.jsonl');
    writeFileSync(f, head);
    let reads = 0;
    const cache = createForkParentCache({
      read: (p) => {
        reads++;
        return readForkParent(p);
      },
    });
    assert.equal(cache.peek(f), null);
    assert.equal(await cache.refresh(f), false);
    assert.equal(reads, 1);
    // 変わっていなければ読まない
    assert.equal(await cache.refresh(f), false);
    assert.equal(reads, 1);
    appendFileSync(f, line({ type: 'user', forkedFrom: { sessionId: A, messageUuid: 'u1' } }));
    assert.equal(await cache.refresh(f), true);
    assert.equal(cache.peek(f), A);
    assert.equal(await cache.refresh(f), false);
    assert.equal(reads, 2);
  });

  it('キャッシュ: 並行の refresh は 1 回の読み取りを共有する。無いファイルは false', async () => {
    const f = join(dir, 'shared.jsonl');
    writeFileSync(f, head + line({ type: 'user', forkedFrom: { sessionId: B, messageUuid: 'u1' } }));
    let reads = 0;
    const cache = createForkParentCache({
      read: (p) => {
        reads++;
        return readForkParent(p);
      },
    });
    const [r1, r2] = await Promise.all([cache.refresh(f), cache.refresh(f)]);
    assert.deepEqual([r1, r2], [true, true]);
    assert.equal(reads, 1);
    assert.equal(await cache.refresh(join(dir, 'missing.jsonl')), false);
  });

  it('キャッシュ: set() で入れた親は読み直さない', async () => {
    const f = join(dir, 'set.jsonl');
    writeFileSync(f, head);
    const cache = createForkParentCache({
      read: () => {
        throw new Error('読まないはず');
      },
    });
    cache.set(f, A);
    assert.equal(cache.peek(f), A);
    assert.equal(await cache.refresh(f), false);
    cache.set(f, '../bad');
    assert.equal(cache.peek(f), A);
  });
});

describe('shouldOpenForkParent', () => {
  it('分岐（forkedFrom が付け替え前の ID）で、分岐元のタブが無ければ tmux で開く', () => {
    assert.equal(shouldOpenForkParent({ forkedFromId: A, previousId: A, sessions: [tab('b', B)] }), 'tmux');
  });

  it('/clear（forkedFrom が無い・元の ID と違う）では開かない', () => {
    assert.equal(shouldOpenForkParent({ forkedFromId: null, previousId: A, sessions: [] }), null);
    assert.equal(shouldOpenForkParent({ forkedFromId: C, previousId: A, sessions: [] }), null);
  });

  it('同じ claudeSessionId のタブが既にあれば開かない', () => {
    const sessions = [tab('b', B), { ...tab('r', A), type: 'readonly' }];
    assert.equal(shouldOpenForkParent({ forkedFromId: A, previousId: A, sessions }), null);
  });

  it('分岐元がどこかで起動中なら resume せず閲覧タブにする', () => {
    const running = [{ sessionId: C }, { sessionId: A }];
    assert.equal(shouldOpenForkParent({ forkedFromId: A, previousId: A, sessions: [], running }), 'readonly');
    assert.equal(
      shouldOpenForkParent({ forkedFromId: A, previousId: A, sessions: [], running: [{ sessionId: C }] }),
      'tmux',
    );
  });
});

describe('JsonlWatcher の置き場の上書き', () => {
  it('projectDir を渡すとその置き場を監視し、getSessionMeta / getTargetFile もそれを返す', async () => {
    const { JsonlWatcher } = await import('../server/jsonl-watcher.js');
    const watcher = new JsonlWatcher();
    watcher.startWatching({
      bridgeSessionId: 'r1',
      cwd: '/tmp/bridge-fork-nowhere',
      resumeSessionId: A,
      attachExisting: true,
      projectDir: '-home-u-gh-app--claude-worktrees-x',
      onMessage: () => {},
    });
    try {
      assert.deepEqual(watcher.getSessionMeta('r1'), {
        claudeSessionId: A,
        projectDir: '-home-u-gh-app--claude-worktrees-x',
      });
      assert.ok(watcher.getTargetFile('r1').endsWith(`/-home-u-gh-app--claude-worktrees-x/${A}.jsonl`));
      assert.equal(watcher.getTargetFile('none'), null);
    } finally {
      watcher.stopAll();
    }
  });
});
