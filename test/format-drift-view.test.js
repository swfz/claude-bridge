import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  DRIFT_CHECK_LABELS,
  driftCheckLabel,
  driftCountLabel,
  driftEntryView,
  driftTriggerTitle,
} from '../client/src/utils/formatDrift.js';
import { DRIFT_CHECK_LABELS as SERVER_LABELS } from '../server/format-drift.js';

const entry = (extra = {}) => ({
  id: 'abcd1234',
  check: 'choice_prompt',
  version: '2.1.340',
  message: '質問文が空でした',
  savedPath: '/home/u/.claude-bridge/format-drift/abcd1234.txt',
  sessionLabel: 'my-tab',
  firstSeenAt: new Date(2026, 11, 10, 9, 0).getTime(),
  lastSeenAt: new Date(2026, 11, 10, 9, 5).getTime(),
  count: 3,
  ...extra,
});

describe('formatDrift', () => {
  it('検知器のラベルはサーバーと同じ', () => {
    assert.deepEqual(DRIFT_CHECK_LABELS, SERVER_LABELS);
    assert.equal(driftCheckLabel('vim_insert'), 'vim の INSERT 復帰');
    assert.equal(driftCheckLabel('new_check'), 'new_check');
    assert.equal(driftCheckLabel(undefined), '不明');
  });

  it('件数は 0 なら空、9 件を超えたら 9+', () => {
    assert.equal(driftCountLabel([]), '');
    assert.equal(driftCountLabel(null), '');
    assert.equal(driftCountLabel([1, 2]), '2');
    assert.equal(driftCountLabel(Array.from({ length: 10 })), '9+');
  });

  it('1 件分の表示値を作る', () => {
    const v = driftEntryView(entry(), { now: new Date(2026, 11, 10, 12, 0) });
    assert.deepEqual(v, {
      id: 'abcd1234',
      label: '選択肢の画面',
      message: '質問文が空でした',
      version: 'v2.1.340',
      count: 3,
      lastSeen: '09:05',
      savedPath: '/home/u/.claude-bridge/format-drift/abcd1234.txt',
      sessionLabel: 'my-tab',
    });
  });

  it('共有モードでは保存先とタブ名を出さない', () => {
    const v = driftEntryView(entry(), { shareMode: true });
    assert.equal(v.savedPath, null);
    assert.equal(v.sessionLabel, null);
  });

  it('欠けた値は既定に倒す（日付が違えば日付付き）', () => {
    const v = driftEntryView(
      { id: 'x', check: 'unknown_status', lastSeenAt: new Date(2026, 11, 9, 23, 1).getTime() },
      { now: new Date(2026, 11, 10, 12, 0) },
    );
    assert.equal(v.version, 'バージョン不明');
    assert.equal(v.count, 1);
    assert.equal(v.message, '');
    assert.equal(v.lastSeen, '12/9 23:01');
    assert.equal(v.savedPath, null);
    assert.equal(v.sessionLabel, null);
    assert.equal(driftEntryView({ id: 'y', check: 'x' }).lastSeen, '');
  });

  it('トリガーの title に件数と検知器名（重複なし）を並べる', () => {
    const t = driftTriggerTitle([entry(), entry({ id: 'b' }), entry({ id: 'c', check: 'vim_insert' })]);
    assert.match(t, /3 件: 選択肢の画面 \/ vim の INSERT 復帰/);
    assert.match(driftTriggerTitle(null), /0 件/);
  });
});
