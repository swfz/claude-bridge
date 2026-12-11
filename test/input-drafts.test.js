import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  drafts,
  getAttachments,
  migrateDraft,
  patchAttachment,
  setAttachments,
  subscribeAttachments,
} from '../client/src/utils/inputDrafts.js';

describe('migrateDraft', () => {
  it('閉じた閲覧タブの書きかけと添付を tmux タブへ移し、購読者に知らせる', () => {
    drafts.set('r1', '閲覧タブで書いた本文');
    const att = { id: 'a1', name: 'x.png', status: 'done', path: '/p/x.png', previewUrl: 'blob:x' };
    setAttachments('r1', () => [att]);
    let notified = 0;
    const off = subscribeAttachments(() => notified++);
    migrateDraft('r1', 't1');
    off();
    assert.equal(drafts.get('t1'), '閲覧タブで書いた本文');
    assert.equal(drafts.has('r1'), false);
    assert.deepEqual(getAttachments('t1'), [att]);
    // object URL はそのまま（revoke しない）
    assert.equal(getAttachments('t1')[0].previewUrl, 'blob:x');
    assert.deepEqual(getAttachments('r1'), []);
    assert.ok(notified >= 1);
  });

  it('移し先に本文があれば上書きしない。添付は後ろに足す', () => {
    drafts.set('r2', '古い');
    drafts.set('t2', '新しい');
    setAttachments('t2', () => [{ id: 'b1' }]);
    setAttachments('r2', () => [{ id: 'b2' }]);
    migrateDraft('r2', 't2');
    assert.equal(drafts.get('t2'), '新しい');
    assert.equal(drafts.has('r2'), false);
    assert.deepEqual(
      getAttachments('t2').map((a) => a.id),
      ['b1', 'b2'],
    );
  });

  it('付け替えの前に始めたアップロードの完了は移し先に書く', () => {
    setAttachments('r3', () => [{ id: 'c1', status: 'uploading' }]);
    migrateDraft('r3', 't3');
    patchAttachment('r3', 'c1', { status: 'done', path: '/p/c.txt' });
    assert.deepEqual(getAttachments('t3'), [{ id: 'c1', status: 'done', path: '/p/c.txt' }]);
    assert.deepEqual(getAttachments('r3'), []);
  });

  it('何も無ければ何もしない・同じ ID や空は無視する', () => {
    migrateDraft('r4', 't4');
    assert.equal(drafts.has('t4'), false);
    assert.deepEqual(getAttachments('t4'), []);
    drafts.set('s', 'x');
    migrateDraft('s', 's');
    migrateDraft(null, 's');
    assert.equal(drafts.get('s'), 'x');
  });
});
