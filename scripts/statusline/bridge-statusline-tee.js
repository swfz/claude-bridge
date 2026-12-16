#!/usr/bin/env node
// claude-bridge statusLine tee。
// Claude Code の statusLine コマンドとしてこのスクリプトが登録され、stdin で渡ってくる
// JSON（cwd/cost/rate_limits 等）のうち rate_limits だけをファイルに横流ししてから、
// 元々登録されていた statusLine コマンドへそのまま引き継ぐ（表示は一切変えない）。
// 依存を持たず（node 組み込みのみ）、statusLine は毎ターン呼ばれるため軽量に保つ。
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { spawn } from 'child_process';
import { join } from 'path';
import { homedir } from 'os';

const dataDir = process.env.CLAUDE_BRIDGE_DIR || join(homedir(), '.claude-bridge');
const rateLimitsFile = join(dataDir, 'rate-limits.json');
const historyFile = join(dataDir, 'rate-limits-history.jsonl');
const historyStateFile = join(dataDir, 'rate-limits-history-state.json');
const originalFile = join(dataDir, 'statusline-original.json');

function readStdin() {
  try {
    return readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

// 使用率の履歴。最新値（rate-limits.json）からは後でさかのぼれないので、進んだときだけ 1 行追記する。
// アイドル中のセッションは前に受け取った古い値のまま再実行されるので、窓ごとに「新しい窓に移った」か
// 「同じ窓で使用率が上がった」ときだけ記録する（resets_at は数秒ずれることがあるので 1 分の幅を見る）。
function appendHistory(rateLimits, ts) {
  let last = {};
  try {
    last = JSON.parse(readFileSync(historyStateFile, 'utf-8')) || {};
  } catch {
    // 初回・壊れているときは今の値から始める
  }
  let advanced = false;
  for (const [name, value] of Object.entries(rateLimits)) {
    if (typeof value?.used_percentage !== 'number' || typeof value?.resets_at !== 'number') continue;
    const prev = last[name];
    const newWindow = !prev || value.resets_at > prev.resets_at + 60;
    const sameWindow = prev && Math.abs(value.resets_at - prev.resets_at) <= 60;
    if (!newWindow && !(sameWindow && value.used_percentage > prev.used_percentage)) continue;
    last[name] = { used_percentage: value.used_percentage, resets_at: value.resets_at };
    advanced = true;
  }
  if (!advanced) return;
  appendFileSync(historyFile, `${JSON.stringify({ ts, rate_limits: last })}\n`);
  const tmp = `${historyStateFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(last));
  renameSync(tmp, historyStateFile);
}

const stdinRaw = readStdin();

// tee: rate_limits だけを抜き出してアトミックに保存する。
// ここで何が起きても（parse 不能・書き込み失敗）statusline 自体は壊さない。
try {
  const hook = JSON.parse(stdinRaw);
  if (hook && typeof hook.rate_limits === 'object' && hook.rate_limits !== null) {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${rateLimitsFile}.tmp`;
    const ts = Date.now();
    writeFileSync(tmp, JSON.stringify({ rate_limits: hook.rate_limits, ts }));
    renameSync(tmp, rateLimitsFile);
    appendHistory(hook.rate_limits, ts);
  }
} catch (e) {
  process.stderr.write(`[claude-bridge] statusline tee failed: ${e.message}\n`);
}

// 元の statusLine コマンドへ処理を引き継ぐ。未登録なら何も出力せず終了する。
let original;
try {
  original = JSON.parse(readFileSync(originalFile, 'utf-8'));
} catch {
  original = null;
}

const command = original?.command;
if (!command) {
  process.exit(0);
}

const child = spawn(command, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] });
// 元コマンドが stdin を読まずに終了すると EPIPE が飛ぶが、それで statusline を壊さない
child.stdin.on('error', () => {});
child.stdin.write(stdinRaw);
child.stdin.end();
child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (e) => {
  process.stderr.write(`[claude-bridge] statusline original command failed: ${e.message}\n`);
  process.exit(0);
});
