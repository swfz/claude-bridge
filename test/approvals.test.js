import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { approvalKindOf, askKindOf } from '../server/approvals.js';

describe('askKindOf', () => {
  it('応答の末尾から、何の確認かを決める', () => {
    assert.equal(askKindOf('PR を作りました。CI が通ったのでマージしてよいですか？'), 'merge');
    assert.equal(askKindOf('コミットして PR を作ってよいですか？'), 'deliver');
    assert.equal(askKindOf('この形で作り始めてよいですか？'), 'proceed');
    assert.equal(askKindOf(`マージ済みです。${'あ'.repeat(200)}`), 'proceed');
  });
});

describe('approvalKindOf', () => {
  it('承認だけの短い返事を、直前の確認の種類で分ける', () => {
    assert.equal(approvalKindOf('おｋ', 'deliver'), 'deliver');
    assert.equal(approvalKindOf('OK。', null), 'proceed');
    assert.equal(approvalKindOf('merge ok', 'proceed'), 'merge');
  });

  it('否定・保留・報告は承認に数えない', () => {
    for (const text of ['マージしないで', 'マージまだ', 'マージした', '進めないで', 'やめて']) {
      assert.equal(approvalKindOf(text, 'merge'), null, text);
    }
  });

  it('短い指示・質問・コマンド・追加の指示つきは数えない', () => {
    for (const text of ['サーバ起動して', 'どう？', 'マージした？', '/deliver', 'ok、あと色も直しておいて', '1', '']) {
      assert.equal(approvalKindOf(text, 'merge'), null, text);
    }
  });
});
