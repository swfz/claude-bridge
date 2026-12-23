import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = fileURLToPath(new URL('../scripts/setup-statusline.js', import.meta.url));

// --settings-path / --data-dir で一時ディレクトリに向けて起動する。
// 念のため HOME も一時ディレクトリにして、実際の ~/.claude/settings.json に触れないようにする
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'cb-setup-statusline-'));
  const settingsPath = join(dir, 'settings.json');
  const dataDir = join(dir, 'data');
  const run = (...extra) =>
    spawnSync(process.execPath, [SCRIPT, `--settings-path=${settingsPath}`, `--data-dir=${dataDir}`, ...extra], {
      env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_BRIDGE_DIR: dataDir },
      encoding: 'utf-8',
    });
  const writeSettings = (obj) => writeFileSync(settingsPath, JSON.stringify(obj, null, 2));
  const readSettings = () => JSON.parse(readFileSync(settingsPath, 'utf-8'));
  const readOriginal = () => JSON.parse(readFileSync(join(dataDir, 'statusline-original.json'), 'utf-8'));
  return { run, writeSettings, readSettings, readOriginal };
}

const WRAPPER = /^node .*bridge-statusline-tee\.js$/;

describe('setup-statusline', () => {
  it('既存の statusLine コマンドを退避し、statusLine.command をラッパーにする', () => {
    const { run, writeSettings, readSettings, readOriginal } = setup();
    writeSettings({ model: 'opus', statusLine: { type: 'command', command: 'my-status.sh', padding: 0 } });

    const res = run();
    assert.equal(res.status, 0, res.stderr);

    assert.deepEqual(readOriginal(), { command: 'my-status.sh' });
    const settings = readSettings();
    assert.match(settings.statusLine.command, WRAPPER);
    assert.equal(settings.statusLine.type, 'command');
    assert.equal(settings.statusLine.padding, 0);
    assert.equal(settings.model, 'opus');
  });

  it('2 回目の実行で退避した元のコマンドを上書きしない', () => {
    const { run, writeSettings, readSettings, readOriginal } = setup();
    writeSettings({ statusLine: { type: 'command', command: 'my-status.sh' } });

    assert.equal(run().status, 0);
    assert.equal(run().status, 0);

    assert.deepEqual(readOriginal(), { command: 'my-status.sh' });
    assert.match(readSettings().statusLine.command, WRAPPER);
  });

  it('--uninstall で元のコマンドに戻す', () => {
    const { run, writeSettings, readSettings } = setup();
    writeSettings({ statusLine: { type: 'command', command: 'my-status.sh', padding: 0 } });

    assert.equal(run().status, 0);
    const res = run('--uninstall');
    assert.equal(res.status, 0, res.stderr);

    assert.deepEqual(readSettings().statusLine, { type: 'command', command: 'my-status.sh', padding: 0 });
  });

  it('元が未設定なら --uninstall で statusLine を消す', () => {
    const { run, writeSettings, readSettings, readOriginal } = setup();
    writeSettings({ model: 'opus' });

    assert.equal(run().status, 0);
    assert.deepEqual(readOriginal(), { command: null });
    assert.match(readSettings().statusLine.command, WRAPPER);

    assert.equal(run('--uninstall').status, 0);
    const settings = readSettings();
    assert.equal('statusLine' in settings, false);
    assert.equal(settings.model, 'opus');
  });
});
