import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { nextTabName } from '../server/tab-title.js';

describe('nextTabName', () => {
  it('自動の名前は JSONL の最新のタイトルに合わせる', () => {
    assert.equal(nextTabName({ name: 'tmux: main:2.0' }, { title: 'ホーム改修', customTitle: '' }), 'ホーム改修');
  });

  it('/rename の名前は人が付けた名前より優先する', () => {
    assert.equal(nextTabName({ name: '調査', userNamed: true }, { title: 'x', customTitle: '付け直し' }), '付け直し');
    assert.equal(nextTabName({ name: '閲覧: abc' }, { title: 'x', customTitle: '付け直し' }), '付け直し');
  });

  it('人が付けた名前は自動のタイトルでは上書きしない', () => {
    assert.equal(nextTabName({ name: '調査', userNamed: true }, { title: 'ホーム改修', customTitle: '' }), '調査');
  });

  it('タイトルがまだ無い・JSONL が読めないときは今の名前のまま', () => {
    assert.equal(nextTabName({ name: 'tmux: main:2.0' }, { title: '', customTitle: '' }), 'tmux: main:2.0');
    assert.equal(nextTabName({ name: 'tmux: main:2.0' }, null), 'tmux: main:2.0');
  });
});
