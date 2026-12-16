import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = fileURLToPath(new URL('../scripts/statusline/bridge-statusline-tee.js', import.meta.url));

describe('bridge-statusline-tee の使用率の履歴', () => {
  it('使用率が上がるか新しい窓に移ったときだけ追記する', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-tee-'));
    const send = (pct, resets) =>
      execFileSync(process.execPath, [SCRIPT], {
        input: JSON.stringify({ rate_limits: { seven_day: { used_percentage: pct, resets_at: resets } } }),
        env: { ...process.env, CLAUDE_BRIDGE_DIR: dir },
      });
    const WEEK = 7 * 86400;
    send(10, 1000000);
    send(10, 1000000); // 変化なし
    send(12, 1000001); // リセット時刻の揺れ
    send(11, 1000000); // アイドル中のセッションの古い値
    send(1, 1000000 + WEEK); // 新しい窓
    send(50, 1000000); // 前の窓の古い値
    const rows = readFileSync(join(dir, 'rate-limits-history.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      rows.map((r) => r.rate_limits.seven_day.used_percentage),
      [10, 12, 1],
    );
    assert.equal(typeof rows[0].ts, 'number');
    // 最新値の書き出しは従来どおり
    const latest = JSON.parse(readFileSync(join(dir, 'rate-limits.json'), 'utf-8'));
    assert.equal(latest.rate_limits.seven_day.used_percentage, 50);
  });
});
