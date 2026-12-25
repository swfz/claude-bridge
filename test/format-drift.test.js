import { describe, it, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync, readdirSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  checkStatusValues,
  checkChoicePrompt,
  isSingleSelectAnswer,
  checkChoiceKeyEffect,
  checkVimInsert,
  statusValuesForDrift,
  createMismatchTracker,
  createDriftReporter,
  DRIFT_CHECK_LABELS,
} from '../server/format-drift.js';

const prompt = (extra = {}) => ({
  kind: 'question',
  question: 'どれ？',
  detail: '',
  options: [
    { index: 1, label: 'a', description: '', checked: null, cursor: true, freeText: false },
    { index: 2, label: 'b', description: '', checked: null, cursor: false, freeText: false },
  ],
  multiSelect: false,
  preview: false,
  tabs: null,
  footer: 'Enter to select',
  canCancel: true,
  ...extra,
});

describe('checkStatusValues', () => {
  it('既知の値と null はずれにしない', () => {
    for (const status of ['idle', 'busy', 'waiting', 'shell', null, undefined]) {
      for (const waitingFor of ['input needed', 'permission prompt', 'dialog open', null]) {
        assert.ok(checkStatusValues({ status, waitingFor }).every((r) => r.drift === null));
      }
    }
  });

  it('未知の status / waitingFor は field ごとにずれを返す', () => {
    const [s, w] = checkStatusValues({ status: 'thinking', waitingFor: 'plan approval' });
    assert.equal(s.field, 'status');
    assert.equal(s.drift.check, 'unknown_status');
    assert.equal(s.drift.signature, 'status:thinking');
    assert.match(s.drift.message, /"thinking"/);
    assert.equal(w.field, 'waitingFor');
    assert.equal(w.drift.signature, 'waitingFor:plan approval');
  });

  it('値に混ざった制御文字は落とし、長い値は切る', () => {
    const [s] = checkStatusValues({ status: `a\nb${'x'.repeat(100)}`, waitingFor: null });
    assert.ok(!s.drift.signature.includes('\n'));
    assert.equal(s.drift.signature.length, 'status:'.length + 60);
  });
});

describe('statusValuesForDrift', () => {
  it('ステータスファイルの生の値だけを返し、ブリッジが入れた starting / failed は見ない', () => {
    for (const status of ['starting', 'failed']) {
      const session = { claudePid: 10, status, rawStatus: { status: 'idle', waitingFor: null } };
      const values = statusValuesForDrift(session);
      assert.deepEqual(values, { status: 'idle', waitingFor: null });
      assert.ok(checkStatusValues(values).every((r) => r.drift === null));
    }
  });

  it('claudePid が分からない・まだ読んでいないセッションは判定しない', () => {
    assert.equal(statusValuesForDrift({ claudePid: null, status: 'starting', rawStatus: { status: 'x' } }), null);
    assert.equal(statusValuesForDrift({ claudePid: 10, status: 'starting' }), null);
    assert.equal(statusValuesForDrift(null), null);
  });

  it('生の値に未知のものがあればずれとして判定できる', () => {
    const values = statusValuesForDrift({ claudePid: 10, rawStatus: { status: 'thinking' } });
    assert.deepEqual(values, { status: 'thinking', waitingFor: null });
    assert.equal(checkStatusValues(values)[0].drift.signature, 'status:thinking');
  });
});

describe('checkChoicePrompt', () => {
  it('画面を読めなかったときと待っていないときは判定しない', () => {
    assert.equal(checkChoicePrompt({ waitingFor: 'input needed', read: { ok: false } }), null);
    assert.equal(checkChoicePrompt({ waitingFor: null, read: { ok: true, prompt: null } }), null);
    assert.equal(checkChoicePrompt({ waitingFor: 'input needed', read: null }), null);
  });

  it('input needed でパースできなければずれ', () => {
    const d = checkChoicePrompt({ waitingFor: 'input needed', read: { ok: true, prompt: null } });
    assert.equal(d.check, 'choice_prompt');
    assert.equal(d.signature, 'input-needed:unparsed');
  });

  it('input needed で質問文が空ならずれ（kind が other でも質問があれば正常）', () => {
    const d = checkChoicePrompt({ waitingFor: 'input needed', read: { ok: true, prompt: prompt({ question: '' }) } });
    assert.equal(d.signature, 'input-needed:no-question');
    assert.equal(
      checkChoicePrompt({ waitingFor: 'input needed', read: { ok: true, prompt: prompt({ kind: 'other' }) } }),
      null,
    );
  });

  it('permission prompt はパースできないときだけずれ（質問が空でもよい）', () => {
    assert.equal(
      checkChoicePrompt({ waitingFor: 'permission prompt', read: { ok: true, prompt: null } }).signature,
      'permission:unparsed',
    );
    assert.equal(
      checkChoicePrompt({ waitingFor: 'permission prompt', read: { ok: true, prompt: prompt({ question: '' }) } }),
      null,
    );
  });

  it('dialog open（モーダル）は画面に選択肢が無くてもずれにしない', () => {
    assert.equal(checkChoicePrompt({ waitingFor: 'dialog open', read: { ok: true, prompt: null } }), null);
  });
});

describe('isSingleSelectAnswer / checkChoiceKeyEffect', () => {
  it('単一選択は数字キー 1 つ、preview 付きは数字キー → Enter だけを対象にする', () => {
    assert.equal(isSingleSelectAnswer({ keys: ['2'], prompt: prompt() }), true);
    assert.equal(isSingleSelectAnswer({ keys: ['2', 'Enter'], prompt: prompt() }), false);
    assert.equal(isSingleSelectAnswer({ keys: ['2', 'Enter'], prompt: prompt({ preview: true }) }), true);
    assert.equal(isSingleSelectAnswer({ keys: ['2'], prompt: prompt({ preview: true }) }), false);
  });

  it('AskUserQuestion（kind: question）以外の許可プロンプトなどは対象外', () => {
    assert.equal(isSingleSelectAnswer({ keys: ['1'], prompt: prompt({ kind: 'permission' }) }), false);
    assert.equal(isSingleSelectAnswer({ keys: ['1'], prompt: prompt({ kind: 'other' }) }), false);
    // 並列のツール呼び出しで同じ内容の許可プロンプトが続いても、ずれにしない
    const perm = prompt({ kind: 'permission', question: 'Do you want to proceed?' });
    assert.equal(checkChoiceKeyEffect({ keys: ['1'], before: perm, after: { ...perm } }), null);
  });

  it('送った後に待ち以外の status を一度でも観測していればずれにしない', () => {
    const before = prompt();
    assert.equal(
      checkChoiceKeyEffect({ keys: ['1'], before, after: prompt(), observedStatuses: ['waiting', 'busy'] }),
      null,
    );
    assert.equal(checkChoiceKeyEffect({ keys: ['1'], before, after: prompt(), observedStatuses: ['idle'] }), null);
    // 待ちのまま・読めなかった（null）だけなら判定する
    assert.equal(
      checkChoiceKeyEffect({ keys: ['1'], before, after: prompt(), observedStatuses: ['waiting', null] }).check,
      'choice_key',
    );
  });

  it('複数選択・自由入力・矢印・Tab・Escape・0 は対象外', () => {
    assert.equal(isSingleSelectAnswer({ keys: ['1'], prompt: prompt({ multiSelect: true }) }), false);
    assert.equal(isSingleSelectAnswer({ keys: ['1'], text: 'x', prompt: prompt() }), false);
    for (const k of ['Down', 'Tab', 'Escape', 'Enter', '0']) {
      assert.equal(isSingleSelectAnswer({ keys: [k], prompt: prompt() }), false);
    }
    assert.equal(isSingleSelectAnswer({ keys: ['1'], prompt: null }), false);
    assert.equal(isSingleSelectAnswer({ keys: 'x', prompt: prompt() }), false);
  });

  it('送った後の画面が送る前と全く同じならずれ', () => {
    const before = prompt();
    const d = checkChoiceKeyEffect({ keys: ['1'], before, after: prompt() });
    assert.equal(d.check, 'choice_key');
    assert.equal(d.signature, 'single-select:no-effect');
    const p = checkChoiceKeyEffect({
      keys: ['1', 'Enter'],
      before: prompt({ preview: true }),
      after: prompt({ preview: true }),
    });
    assert.equal(p.signature, 'single-select-preview:no-effect');
    assert.match(p.message, /1 → Enter/);
  });

  it('待ちが解けた・画面が変わった・対象外の操作ならずれにしない', () => {
    const before = prompt();
    assert.equal(checkChoiceKeyEffect({ keys: ['1'], before, after: null }), null);
    assert.equal(checkChoiceKeyEffect({ keys: ['1'], before, after: prompt({ question: '次の質問' }) }), null);
    assert.equal(checkChoiceKeyEffect({ keys: ['Tab'], before, after: prompt() }), null);
  });
});

describe('checkVimInsert', () => {
  it('-- INSERT -- が出ていればずれなし、出ていなければずれ', () => {
    const rule = '─'.repeat(40);
    assert.equal(checkVimInsert([rule, '❯ ', rule, '  -- INSERT -- ⏵⏵'].join('\n')), null);
    // 会話の本文に写っているだけなら出ていない
    assert.equal(checkVimInsert(['-- INSERT --', rule, '❯ ', rule, '  ⏵⏵'].join('\n')).check, 'vim_insert');
    assert.equal(checkVimInsert('foo').check, 'vim_insert');
    assert.equal(checkVimInsert(null).check, 'vim_insert');
  });

  it('更新のお知らせがフッターに出ている間はずれにしない（会話の本文にあるだけならずれ）', () => {
    const rule = '─'.repeat(40);
    const notice = '  • updated to 2.1.356 · /changelog';
    assert.equal(checkVimInsert([rule, '❯ i', rule, '  master', notice].join('\n')), null);
    assert.equal(checkVimInsert([notice, rule, '❯ i', rule, '  master'].join('\n')).check, 'vim_insert');
  });
});

describe('createMismatchTracker', () => {
  it('同じずれが threshold 回続いたときに 1 回だけ真を返す', () => {
    const t = createMismatchTracker({ threshold: 2 });
    assert.equal(t.observe('a', 'x'), false);
    assert.equal(t.observe('a', 'x'), true);
    assert.equal(t.observe('a', 'x'), false);
    assert.equal(t.observe('a', 'x'), false);
  });

  it('途中で正常に戻るか別のずれになったら数え直す', () => {
    const t = createMismatchTracker({ threshold: 2 });
    t.observe('a', 'x');
    t.observe('a', null);
    assert.equal(t.observe('a', 'x'), false);
    assert.equal(t.observe('a', 'y'), false);
    assert.equal(t.observe('a', 'y'), true);
    t.clear('a');
    assert.equal(t.observe('a', 'y'), false);
  });

  it('threshold 1 は始まった回だけ真。key ごとに独立', () => {
    const t = createMismatchTracker({ threshold: 1 });
    assert.equal(t.observe('a', 'x'), true);
    assert.equal(t.observe('b', 'x'), true);
    assert.equal(t.observe('a', 'x'), false);
  });

  it('threshold の既定は 2', () => {
    const t = createMismatchTracker();
    assert.equal(t.observe('a', 'x'), false);
    assert.equal(t.observe('a', 'x'), true);
  });
});

describe('createDriftReporter', () => {
  let dir;
  let clock;
  let changes;
  const make = (extra = {}) =>
    createDriftReporter({ dataDir: dir, now: () => clock, onChange: (e) => changes.push(e), ...extra });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'drift-'));
    clock = 1000;
    changes = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const drift = {
    check: 'choice_prompt',
    version: '2.1.340',
    signature: 'input-needed:no-question',
    message: '質問文が空',
  };

  it('記録してサンプルを 0600 で保存し、一覧を永続化して onChange に渡す', async () => {
    const r = make();
    const e = await r.report({ ...drift, sample: 'screen text', sessionLabel: 'tab-a' });
    assert.match(e.id, /^[0-9a-f]{8}$/);
    assert.equal(e.count, 1);
    assert.equal(e.firstSeenAt, 1000);
    assert.equal(e.sessionLabel, 'tab-a');
    assert.equal(e.savedPath, join(dir, 'format-drift', `${e.id}.txt`));
    assert.equal(readFileSync(e.savedPath, 'utf-8'), 'screen text');
    assert.equal(statSync(e.savedPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'format-drift')).mode & 0o777, 0o700);
    const saved = JSON.parse(readFileSync(join(dir, 'format-drift.json'), 'utf-8'));
    assert.equal(saved.entries[0].id, e.id);
    assert.equal(changes.at(-1)[0].id, e.id);
  });

  it('同じ check + version + signature は回数と最終時刻だけ更新する', async () => {
    const r = make();
    const first = await r.report({ ...drift, sample: 'one' });
    clock = 2000;
    const second = await r.report({ ...drift, sample: 'two', sessionLabel: 'tab-b' });
    assert.equal(second.id, first.id);
    assert.equal(second.count, 2);
    assert.equal(second.firstSeenAt, 1000);
    assert.equal(second.lastSeenAt, 2000);
    assert.equal(second.sessionLabel, 'tab-b');
    // 最初のサンプルを残す
    assert.equal(readFileSync(first.savedPath, 'utf-8'), 'one');
    assert.equal(r.list().length, 1);
  });

  it('バージョンか signature が違えば別のエントリ。新しい順に並ぶ', async () => {
    const r = make();
    await r.report(drift);
    clock = 2000;
    await r.report({ ...drift, version: '2.1.341' });
    clock = 3000;
    await r.report({ ...drift, signature: 'other' });
    const list = r.list();
    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((e) => e.lastSeenAt),
      [3000, 2000, 1000],
    );
  });

  it('サンプル無しは savedPath が null で、後から来たサンプルで埋める', async () => {
    const r = make();
    const e = await r.report(drift);
    assert.equal(e.savedPath, null);
    const again = await r.report({ ...drift, sample: 'later' });
    assert.equal(readFileSync(again.savedPath, 'utf-8'), 'later');
  });

  it('エントリ数とサンプル数に上限がある（古いものから消える）', async () => {
    const r = make({ maxEntries: 2, maxSamples: 2 });
    const ids = [];
    for (let i = 0; i < 3; i++) {
      clock = 1000 + i;
      const e = await r.report({ ...drift, signature: `s${i}`, sample: `screen ${i}` });
      ids.push(e.id);
      // mtime で古い順を決めるので、書いた順に時刻をずらす
      utimesSync(e.savedPath, new Date(1000 + i * 1000), new Date(1000 + i * 1000));
    }
    await r.report({ ...drift, signature: 's3', sample: 'screen 3' });
    assert.equal(r.list().length, 2);
    assert.equal(readdirSync(join(dir, 'format-drift')).length, 2);
    assert.ok(!existsSync(join(dir, 'format-drift', `${ids[0]}.txt`)));
  });

  it('サンプルを消したエントリは savedPath を null にする', async () => {
    const r = make({ maxEntries: 10, maxSamples: 1 });
    const first = await r.report({ ...drift, signature: 'a', sample: 'a' });
    utimesSync(first.savedPath, new Date(1000), new Date(1000));
    clock = 2000;
    const second = await r.report({ ...drift, signature: 'b', sample: 'b' });
    const byId = Object.fromEntries(r.list().map((e) => [e.id, e]));
    assert.equal(byId[first.id].savedPath, null);
    assert.equal(byId[second.id].savedPath, second.savedPath);
    const saved = JSON.parse(readFileSync(join(dir, 'format-drift.json'), 'utf-8')).entries;
    assert.equal(saved.find((e) => e.id === first.id).savedPath, null);
  });

  it('dismiss は 1 件・全件を閉じ、サンプルは残す', async () => {
    const r = make();
    const a = await r.report({ ...drift, sample: 'a' });
    const b = await r.report({ ...drift, signature: 'b', sample: 'b' });
    await r.dismiss(a.id);
    assert.deepEqual(
      r.list().map((e) => e.id),
      [b.id],
    );
    assert.ok(existsSync(a.savedPath));
    await r.dismiss();
    assert.equal(r.list().length, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, 'format-drift.json'), 'utf-8')).entries.length, 0);
  });

  it('dismiss は不正な id・無い id では何もしない', async () => {
    const r = make();
    await r.report(drift);
    const n = changes.length;
    await r.dismiss('../x');
    await r.dismiss('nothere');
    assert.equal(r.list().length, 1);
    assert.equal(changes.length, n);
  });

  it('load は保存した一覧を読み、壊れていれば空にする', async () => {
    const r = make();
    const e = await r.report(drift);
    const r2 = make();
    await r2.load();
    assert.equal(r2.list()[0].id, e.id);
    assert.equal(changes.at(-1)[0].id, e.id);

    writeFileSync(join(dir, 'format-drift.json'), '{broken');
    const r3 = make();
    await r3.load();
    assert.deepEqual(r3.list(), []);

    writeFileSync(join(dir, 'format-drift.json'), JSON.stringify({ entries: [{ id: 'x' }, null, 'y'] }));
    const r4 = make();
    await r4.load();
    assert.deepEqual(r4.list(), []);
  });

  it('load は id がファイル名に使えない形のエントリを捨てる', async () => {
    writeFileSync(
      join(dir, 'format-drift.json'),
      JSON.stringify({
        entries: [
          { id: '../../evil', check: 'choice_prompt', signature: 's', version: null, count: 1 },
          { id: 'a/b', check: 'choice_prompt', signature: 's', version: null, count: 1 },
          { id: 'good-1', check: 'choice_prompt', signature: 's', version: null, count: 1 },
        ],
      }),
    );
    const r = make();
    await r.load();
    assert.deepEqual(
      r.list().map((e) => e.id),
      ['good-1'],
    );
    // 残ったエントリにサンプルを足しても、データディレクトリの外には書かない
    const e = await r.report({ check: 'choice_prompt', version: null, signature: 's', message: 'm', sample: 'x' });
    assert.equal(e.savedPath, join(dir, 'format-drift', 'good-1.txt'));
  });

  it('list は中身の写しを返す（外から書き換えても記録は変わらない）', async () => {
    const r = make();
    await r.report(drift);
    r.list()[0].count = 99;
    assert.equal(r.list()[0].count, 1);
  });

  it('既定の onChange でも動き、すべての検知器にラベルがある', async () => {
    const r = createDriftReporter({ dataDir: dir });
    await r.report(drift);
    assert.equal(r.list().length, 1);
    for (const check of ['choice_prompt', 'unknown_status', 'choice_key', 'vim_insert']) {
      assert.ok(DRIFT_CHECK_LABELS[check]);
    }
  });
});
