import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = fileURLToPath(new URL('../scripts/setup-hooks.js', import.meta.url));

// HOME と CLAUDE_BRIDGE_DIR を一時ディレクトリに向けて起動する（実際の ~/.claude/settings.json は触らない）
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'cb-setup-hooks-'));
  const dataDir = join(home, 'bridge-data');
  const settingsPath = join(home, '.claude', 'settings.json');
  const run = () =>
    spawnSync(process.execPath, [SCRIPT], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_BRIDGE_DIR: dataDir },
      encoding: 'utf-8',
    });
  const writeSettings = (content) => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(settingsPath, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  };
  const readSettings = () => JSON.parse(readFileSync(settingsPath, 'utf-8'));
  return { home, dataDir, settingsPath, run, writeSettings, readSettings };
}

const bridgeStopHooks = (settings) =>
  (settings.hooks.Stop || []).filter((h) => JSON.stringify(h).includes('bridge-check-inbox'));

describe('setup-hooks', () => {
  it('settings.json が無い状態から実行すると Stop フック・allowWrite・inbox を用意する', () => {
    const { dataDir, run, readSettings } = setup();
    const res = run();
    assert.equal(res.status, 0, res.stderr);

    const settings = readSettings();
    const stop = bridgeStopHooks(settings);
    assert.equal(stop.length, 1);
    assert.equal(stop[0].hooks[0].type, 'command');
    assert.match(stop[0].hooks[0].command, /^node .*bridge-check-inbox\.js$/);
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, [dataDir]);
    assert.ok(existsSync(join(dataDir, 'inbox')));
  });

  it('既存の他のフック・他の設定キーを残す', () => {
    const { dataDir, run, writeSettings, readSettings } = setup();
    const userStop = { hooks: [{ type: 'command', command: 'echo user-stop' }] };
    const userPreToolUse = [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }];
    writeSettings({
      model: 'opus',
      permissions: { allow: ['Bash(ls:*)'] },
      sandbox: { enabled: true, filesystem: { allowWrite: ['/tmp/other'] } },
      hooks: { Stop: [userStop], PreToolUse: userPreToolUse },
    });

    const res = run();
    assert.equal(res.status, 0, res.stderr);

    const settings = readSettings();
    assert.equal(settings.model, 'opus');
    assert.deepEqual(settings.permissions, { allow: ['Bash(ls:*)'] });
    assert.equal(settings.sandbox.enabled, true);
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, ['/tmp/other', dataDir]);
    assert.deepEqual(settings.hooks.PreToolUse, userPreToolUse);
    assert.deepEqual(settings.hooks.Stop[0], userStop);
    assert.equal(bridgeStopHooks(settings).length, 1);
  });

  it('2 回実行しても claude-bridge 由来の Stop フックと allowWrite の要素が重複しない', () => {
    const { dataDir, run, writeSettings, readSettings } = setup();
    writeSettings({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }] } });

    assert.equal(run().status, 0);
    assert.equal(run().status, 0);

    const settings = readSettings();
    assert.equal(bridgeStopHooks(settings).length, 1);
    assert.equal(settings.hooks.Stop.length, 2);
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, [dataDir]);
    const sessionStart = (settings.hooks.SessionStart || []).filter((h) =>
      JSON.stringify(h).includes('bridge-session-start'),
    );
    assert.ok(sessionStart.length <= 1);
  });

  it('壊れた JSON の settings.json では exit code 1 になり、ファイルを書き換えない', () => {
    const { settingsPath, run, writeSettings } = setup();
    const broken = '{ "hooks": ';
    writeSettings(broken);

    const res = run();
    assert.equal(res.status, 1);
    assert.match(res.stderr, /settings\.json の読み込みに失敗/);
    assert.equal(readFileSync(settingsPath, 'utf-8'), broken);
  });
});
