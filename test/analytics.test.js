import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  LONG_TURN_MS,
  MAX_GAP_MS,
  RUN_ENDS,
  accumulateRecord,
  emptyEntry,
  getAnalytics,
  hasChecklist,
  openRun,
} from '../server/analytics.js';

const MIN = 60 * 1000;
// 週の途中（水曜の正午・ローカル）を基準にする
const BASE = new Date(2026, 10, 18, 12, 0, 0).getTime();
const at = (min) => new Date(BASE + min * MIN).toISOString();
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

const prompt = (min, text = '直して') => ({
  type: 'user',
  timestamp: at(min),
  message: { role: 'user', content: text },
});
const reply = (min, extra = {}) => ({
  type: 'assistant',
  timestamp: at(min),
  message: { role: 'assistant', content: [{ type: 'text', text: 'はい' }], ...extra },
});
const call = (min, id, name, input = {}) => reply(min, { content: [{ type: 'tool_use', id, name, input }] });
const result = (min, id, extra = {}, block = {}) => ({
  type: 'user',
  timestamp: at(min),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...block }] },
  ...extra,
});
const ended = (min) => ({ type: 'system', subtype: 'turn_duration', timestamp: at(min) });

function run(records, options) {
  const entry = emptyEntry();
  for (const record of records) accumulateRecord(record, entry, options);
  return entry;
}
const activeMin = (records) => run(records).open.active / MIN;

describe('accumulateRecord: 連続稼働時間', () => {
  it('指示から最後の動きまでを足し、次の指示で確定する', () => {
    const entry = run([prompt(0), reply(2), call(3, 'a', 'Bash'), result(8, 'a'), ended(8), prompt(30)]);
    assert.deepEqual(entry.turns, [[BASE, 8 * MIN, '']]);
    assert.equal(entry.open.start, BASE + 30 * MIN);
  });

  it('応答の無い指示（/clear など）は数えない', () => {
    assert.deepEqual(run([prompt(0), prompt(5)]).turns, []);
  });

  it('質問への回答待ちと、人の許可を待ったツールは除く', () => {
    assert.equal(activeMin([prompt(0), call(1, 'q', 'AskUserQuestion'), result(9, 'q'), reply(10)]), 2);
    const approved = { permissionDecision: { decision: 'accept', source: 'user_temporary' } };
    assert.equal(activeMin([prompt(0), call(1, 'b', 'Bash'), result(9, 'b', approved), reply(10)]), 2);
    const auto = { permissionDecision: { decision: 'accept', source: 'config' } };
    assert.equal(activeMin([prompt(0), call(1, 'b', 'Bash'), result(9, 'b', auto), reply(10)]), 10);
  });

  it('間隔は 10 分まで。サブエージェントを待っている間は上限をかけない', () => {
    assert.equal(activeMin([prompt(0), call(0, 'b', 'Bash'), result(120, 'b')]), MAX_GAP_MS / MIN);
    assert.equal(activeMin([prompt(0), call(0, 'g', 'Agent'), result(120, 'g')]), 120);
  });

  it('ターンの終了後は、サブエージェントの報告で起きたときだけ間隔を足す', () => {
    const peer = { origin: { kind: 'peer', handback: true, name: 'Explore' }, isMeta: true };
    const report = { ...prompt(40, '<agent-message from="x">済</agent-message>'), ...peer };
    assert.equal(activeMin([prompt(0), reply(1), ended(1), report, reply(41)]), 41);
    const note = (usage) => ({
      ...prompt(
        40,
        `<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n<summary>s</summary>\n${usage}</task-notification>`,
      ),
      origin: { kind: 'task-notification' },
    });
    const usage = '<usage><subagent_tokens>10</subagent_tokens></usage>\n';
    assert.equal(activeMin([prompt(0), reply(1), ended(1), note(usage), reply(41)]), 41);
    // シェルの終了で起きた分は数えない
    assert.equal(activeMin([prompt(0), reply(1), ended(1), note(''), reply(41)]), 2);
  });

  it('turn_duration が無くても、言い終えた応答の後の待ちは足さない', () => {
    const done = (min, id) => reply(min, { id, stop_reason: 'end_turn' });
    const note = {
      ...prompt(40, '<task-notification>\n<task-id>x</task-id>\n<summary>s</summary>\n</task-notification>'),
      origin: { kind: 'task-notification' },
    };
    assert.equal(activeMin([prompt(0), done(1, 'm1'), note, done(41, 'm2')]), 2);
    // 同じ応答が複数行に分かれていても、行の間は稼働に数える
    assert.equal(activeMin([prompt(0), done(1, 'm1'), done(3, 'm1'), note, done(41, 'm2')]), 4);
  });

  it('指示の文面は 15 分以上走ったものだけ残す', () => {
    const long = [prompt(0, '長い作業'), call(0, 'g', 'Agent'), result(LONG_TURN_MS / MIN, 'g'), prompt(60)];
    assert.equal(run(long).turns[0][2], '長い作業');
    assert.equal(run([prompt(0, '短い作業'), reply(14), prompt(60)]).turns[0][2], '');
  });

  it('/branch の複製とサブエージェントの先頭の指示は数えない', () => {
    const copied = [prompt(0), reply(1)].map((r) => ({ ...r, forkedFrom: { sessionId: 'x' } }));
    assert.equal(run(copied).open, null);
    assert.equal(run([prompt(0), reply(1)], { sub: true }).open, null);
  });
});

// 区間を [分, 終わり方] で見る
const runsOf = (entry) => entry.runs.map(([, ms, end]) => [ms / MIN, RUN_ENDS[end]]);
const interrupt = (min, text = '[Request interrupted by user]') => prompt(min, [{ type: 'text', text }]);

describe('accumulateRecord: 人が介入するまでの区間', () => {
  const approved = { permissionDecision: { decision: 'accept', source: 'user_temporary' } };
  const rejected = { permissionDecision: { decision: 'reject', source: 'user_reject' } };
  const auto = { permissionDecision: { decision: 'accept', source: 'config' } };

  it('人の許可・拒否、質問への回答で区切る。自動の許可では区切らない', () => {
    const entry = run([
      prompt(0),
      call(1, 'a', 'Bash'),
      result(3, 'a', auto),
      call(4, 'b', 'Bash'),
      result(20, 'b', approved),
      call(22, 'q', 'AskUserQuestion'),
      result(30, 'q'),
      reply(33),
    ]);
    assert.deepEqual(runsOf(entry), [
      [4, 'permission'],
      [2, 'question'],
    ]);
    // 進行中の区間は done として返す
    const [ms, runMs, end] = openRun(entry.open);
    assert.deepEqual([ms, runMs / MIN, RUN_ENDS[end]], [BASE + 33 * MIN, 3, 'done']);
  });

  it('次の指示で区切る。承認だけの返事なら approval、普通の指示なら done', () => {
    const entry = run([prompt(0), reply(5), ended(5), prompt(30, 'ok'), reply(32), ended(32), prompt(40, '次はこれ')]);
    assert.deepEqual(runsOf(entry), [
      [5, 'approval'],
      [2, 'done'],
    ]);
  });

  it('中断で区切る。拒否の直後に書かれる中断の印は、同じ介入なので数えない', () => {
    const entry = run([prompt(0), call(1, 'a', 'Bash'), interrupt(6), prompt(7, 'やっぱりこっち'), reply(9)]);
    assert.deepEqual(runsOf(entry), [[6, 'interrupt']]);
    const denied = run([
      prompt(0),
      call(2, 'a', 'Bash'),
      result(5, 'a', rejected),
      interrupt(5, '[Request interrupted by user for tool use]'),
      prompt(6, '別の方法で'),
    ]);
    assert.deepEqual(runsOf(denied), [[2, 'permission']]);
  });

  it('応答の無いまま次の介入が来ても区間を作らない。サブエージェントの JSONL は見ない', () => {
    assert.deepEqual(run([prompt(0), prompt(1), reply(3), prompt(4)]).runs.length, 1);
    assert.deepEqual(run([prompt(0), call(1, 'b', 'Bash'), result(3, 'b', approved)], { sub: true }).runs, []);
  });
});

describe('accumulateRecord: トークンとコミット', () => {
  const usage = { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 };

  it('同じ応答の行は 1 回だけ数え、advisor は別に持つ', () => {
    const withAdvisor = {
      ...usage,
      iterations: [
        { type: 'message', ...usage },
        { type: 'advisor_message', model: 'adv', input_tokens: 5 },
      ],
    };
    const row = { ...reply(0, { id: 'm1', model: 'claude-x', usage: withAdvisor }), requestId: 'r1' };
    const entry = run([row, row]);
    assert.deepEqual(Object.values(entry.tokens), [{ 'claude-x': 10, 'adv|advisor': 5 }]);
    assert.deepEqual(run([reply(0, { model: '<synthetic>', usage })]).tokens, {});
  });

  it('成功した git commit だけを数える', () => {
    const commit = { command: 'git commit -m "feat: a"' };
    assert.equal(run([call(0, 'c', 'Bash', commit), result(1, 'c')]).commits.length, 1);
    assert.equal(run([call(0, 'c', 'Bash', commit), result(1, 'c', {}, { is_error: true })]).commits.length, 0);
  });
});

describe('accumulateRecord: 承認だけの返事とスキル', () => {
  const said = (min, text) => reply(min, { content: [{ type: 'text', text }], stop_reason: 'end_turn' });

  it('何の承認かと、返すまでの時間を残す', () => {
    const entry = run([
      prompt(0, '直して'),
      said(1, '直しました。PR を作ってよいですか？'),
      prompt(6, 'おｋ'),
      said(7, 'PR を作りました。マージ待ちです。'),
      prompt(10, 'ok'),
      said(11, '終わりました'),
      prompt(12, '次はこれ'),
    ]);
    assert.deepEqual(
      entry.turns.map((turn) => turn[3]),
      [undefined, ['deliver', 5 * MIN], ['merge', 3 * MIN]],
    );
  });

  it('Claude の作業中に送った承認は、返すまでの時間を持たない', () => {
    assert.deepEqual(run([prompt(0), call(1, 'b', 'Bash'), prompt(2, 'ok'), reply(3)]).open.approval, [
      'proceed',
      null,
    ]);
  });

  it('自分で打ったスキルと Claude が呼んだスキルを分け、組み込みコマンドは数えない', () => {
    const command = (min, name) =>
      prompt(min, `<command-message>x</command-message>\n<command-name>/${name}</command-name>`);
    const expanded = (min) => ({ ...prompt(min, 'Base directory for this skill: /s/deliver\n\n手順'), isMeta: true });
    const entry = run([
      command(0, 'deliver'),
      expanded(0),
      call(1, 's', 'Skill', { skill: 'commit' }),
      result(1, 's'),
      expanded(1),
      reply(2),
      command(3, 'model'),
      prompt(3, '<local-command-stdout>Set model</local-command-stdout>'),
      expanded(4),
    ]);
    assert.deepEqual(
      entry.skills.map(([, name, byHuman]) => [name, byHuman]),
      [
        ['deliver', 1],
        ['commit', 0],
      ],
    );
  });
});

describe('accumulateRecord: スキル呼び出し後のコスト', () => {
  const usage = (input, output, cacheRead = 0) => ({
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
  });
  // 応答ごとに別の id を付ける（同じ id は同じ応答の続きとして usage を 1 回しか数えない）
  const spent = (min, id, u, content = [{ type: 'text', text: 'はい' }]) =>
    reply(min, { id, model: 'm', usage: u, content });
  const body = (min, text) => ({ ...prompt(min, text), isMeta: true, invokedSkill: { name: 'x' } });
  const command = (min, name) =>
    prompt(min, `<command-message>x</command-message>\n<command-name>/${name}</command-name>`);

  it('次の人の指示か次のスキル呼び出しまでの、トークン・出力・ツール数・連続稼働を数える', () => {
    const entry = run([
      prompt(0, '始めて'),
      spent(0, 'r0', usage(100, 10)),
      {
        ...call(1, 's1', 'Skill', { skill: 'commit' }),
        message: {
          ...call(1, 's1', 'Skill').message,
          id: 'r1',
          model: 'm',
          usage: usage(120, 5),
          content: [{ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'commit' } }],
        },
      },
      result(1, 's1'),
      body(1, 'b'.repeat(40)),
      spent(2, 'r2', usage(200, 20), [{ type: 'tool_use', id: 'b1', name: 'Bash', input: {} }]),
      result(3, 'b1'),
      spent(4, 'r3', usage(230, 30), [{ type: 'tool_use', id: 's2', name: 'Skill', input: { skill: 'push-pr' } }]),
      result(4, 's2'),
      spent(6, 'r4', usage(260, 40)),
      prompt(10, '次'),
      spent(11, 'r5', usage(300, 1)),
    ]);
    const [commit, push] = entry.skillRuns;
    // Skill を呼んだ応答の分は数え始める前（r1）。r2 と r3（次の Skill を呼んだ応答）までが commit
    assert.deepEqual(
      [commit.name, commit.human, commit.tokens, commit.output, commit.tools, commit.activeMs, commit.end],
      ['commit', 0, 220 + 260, 50, 1, 3 * MIN, Date.parse(at(4))],
    );
    // push-pr は次の人の指示まで（r4 だけ）
    assert.deepEqual([push.tokens, push.activeMs, push.end], [300, 2 * MIN, Date.parse(at(10))]);
    // 本文: 入力の増え方 200 - 120 - 5 = 75 を、文字数 40 × 1.25 = 50 で抑える。r2〜r5 の 4 回載った
    assert.deepEqual([commit.chars, commit.body, commit.stay], [40, 50, 4]);
    assert.equal(entry.runAt, null);
  });

  it('自分で打ったスキルは本文の展開から数え、最初の応答では本文を文字数で見積もる', () => {
    const entry = run([command(0, 'deliver'), body(0, 'あ'.repeat(30)), spent(1, 'r1', usage(500, 5))]);
    const [deliver] = entry.skillRuns;
    assert.deepEqual(
      [deliver.name, deliver.human, deliver.tokens, deliver.body, deliver.stay],
      ['deliver', 1, 505, 30, 1],
    );
    assert.equal(entry.runAt, 0);
  });

  it('圧縮で本文が外れ、invoked_skills で載せ直されたら戻る', () => {
    const entry = run([
      command(0, 'deliver'),
      body(0, 'x'.repeat(10)),
      spent(1, 'r1', usage(100, 1)),
      { type: 'system', subtype: 'compact_boundary', timestamp: at(2) },
      spent(3, 'r2', usage(50, 1)),
      { type: 'attachment', attachment: { type: 'invoked_skills', skills: [{ name: 'deliver', content: 'x' }] } },
      spent(4, 'r3', usage(60, 1)),
      spent(5, 'r4', usage(70, 1)),
    ]);
    // r1・r3・r4 の 3 回（圧縮直後の r2 には載っていない）
    assert.equal(entry.skillRuns[0].stay, 3);
  });

  it('圧縮後に切って載せ直された本文は、添付の文字数までしか数えない', () => {
    const entry = run([
      command(0, 'deliver'),
      body(0, 'x'.repeat(100)),
      spent(1, 'r1', usage(100, 1)),
      { type: 'system', subtype: 'compact_boundary', timestamp: at(2) },
      {
        type: 'attachment',
        attachment: { type: 'invoked_skills', skills: [{ name: 'deliver', content: 'x'.repeat(8) }] },
      },
      spent(3, 'r2', usage(50, 1)),
    ]);
    // 本文は最初の応答なので文字数の 100。圧縮後は 8 × 1.25 = 10
    assert.deepEqual([entry.skillRuns[0].stay, entry.skillRuns[0].resident], [2, 110]);
  });

  it('1 つの応答で並列に呼んだスキルの本文を、名前でそれぞれに付ける', () => {
    const named = (min, name, text) => ({ ...prompt(min, text), isMeta: true, invokedSkill: { name } });
    const entry = run([
      prompt(0),
      spent(0, 'r0', usage(100, 10)),
      spent(1, 'r1', usage(110, 5), [
        { type: 'tool_use', id: 'a', name: 'Skill', input: { skill: 'plug:alpha' } },
        { type: 'tool_use', id: 'b', name: 'Skill', input: { skill: 'beta' } },
      ]),
      result(1, 'a'),
      result(1, 'b'),
      named(1, 'alpha', 'a'.repeat(40)),
      named(1, 'beta', 'b'.repeat(4)),
    ]);
    assert.deepEqual(
      entry.skillRuns.map((r) => [r.name, r.chars]),
      [
        ['plug:alpha', 40],
        ['beta', 4],
      ],
    );
  });

  it('サブエージェントの JSONL ではスキルのコストを数えない', () => {
    const entry = run([prompt(0), call(1, 's', 'Skill', { skill: 'commit' }), body(1, 'b')], { sub: true });
    assert.deepEqual([entry.skills.length, entry.skillRuns.length], [1, 0]);
    assert.equal(entry.firstMs, BASE);
  });
});

describe('accumulateRecord: 長く走れたセッションの特徴', () => {
  const DAY = '2026-11-18';
  const used = (min, id, usage, extra = {}) => ({
    ...reply(min, { id, model: 'm', usage, ...extra }),
    requestId: id,
  });

  it('最初の指示の長さと手順の有無だけを残す（2 つ目以降の指示は見ない）', () => {
    const entry = run([prompt(0, '- [ ] テスト\n- [ ] docs'), reply(1), prompt(2, '短い')]);
    assert.deepEqual(entry.traits.first, ['- [ ] テスト\n- [ ] docs'.length, true]);
    assert.deepEqual(run([prompt(0, '直して'), reply(1)]).traits.first, [3, false]);
    // スラッシュコマンドはコマンド名と引数で測る
    const command = prompt(0, '<command-name>/deliver</command-name><command-args>merge</command-args>');
    assert.deepEqual(run([command, reply(1)]).traits.first, ['/deliver merge'.length, false]);
    // サブエージェントの先頭は親が渡したタスクなので持たない
    assert.equal(run([prompt(0, '1. a\n2. b'), reply(1)], { sub: true }).traits.first, null);
  });

  it('メインの入力の合計とリクエスト数を日別に持つ（同じ応答の行は 1 回、サブエージェントは数えない）', () => {
    const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 };
    const records = [prompt(0), used(1, 'a', usage), used(1, 'a', usage), used(2, 'b', usage)];
    assert.deepEqual(run(records).traits.days[DAY].slice(0, 2), [230, 2]);
    assert.deepEqual(run(records, { sub: true }).traits.days[DAY].slice(0, 2), [0, 0]);
  });

  it('圧縮・advisor・サブエージェントの起動（うちバックグラウンド）を数える', () => {
    const advisor = { input_tokens: 1, iterations: [{ type: 'message' }, { type: 'advisor_message', model: 'o' }] };
    const entry = run([
      prompt(0),
      { type: 'system', subtype: 'compact_boundary', timestamp: at(1) },
      used(2, 'a', advisor),
      call(3, 'g1', 'Agent', { run_in_background: true }),
      call(4, 'g2', 'Task', {}),
    ]);
    assert.deepEqual(entry.traits.days[DAY].slice(2), [1, 1, 2, 1]);
    // サブエージェントの JSONL の圧縮は数えない
    const sub = run([{ type: 'system', subtype: 'compact_boundary', timestamp: at(1) }], { sub: true });
    assert.equal(sub.traits.days[DAY], undefined);
  });

  it('hasChecklist: チェックボックス・2 行以上の番号付き手順・終わりの条件の見出し語', () => {
    assert.equal(hasChecklist('- [x] 済み'), true);
    assert.equal(hasChecklist('1. 調べる\n2) 直す'), true);
    assert.equal(hasChecklist('1. だけ'), false);
    assert.equal(hasChecklist('受け入れ条件: テストが通る'), true);
    assert.equal(hasChecklist('Acceptance Criteria'), true);
    assert.equal(hasChecklist('直して'), false);
  });
});

describe('getAnalytics', () => {
  it('日ごとにまとめ、追記分だけ足し、-p は分布に混ぜない', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-analytics-'));
    const dir = join(root, 'projects');
    const project = join(dir, '-home-me-app');
    await mkdir(project, { recursive: true });
    const cacheFile = join(root, 'cache.json');
    const pr = { type: 'pr-link', prUrl: 'https://github.com/a/b/pull/1', timestamp: at(3) };
    const main = join(project, 'sess-1.jsonl');
    await writeFile(
      main,
      jsonl([
        { ...prompt(0, '任せた'), entrypoint: 'cli', cwd: '/home/me/app' },
        call(0, 'g', 'Agent'),
        result(20, 'g'),
        pr,
      ]),
    );
    await writeFile(
      join(project, 'sess-2.jsonl'),
      jsonl([{ ...prompt(0), entrypoint: 'sdk-cli' }, reply(1), pr, prompt(-60 * 24 * 7), reply(-60 * 24 * 7 + 1)]),
    );

    const options = { dir, cacheFile, activityCacheFile: join(root, 'activity.json'), now: BASE + 60 * MIN };
    const first = await getAnalytics(options);
    assert.equal(first.from, '2026-11-11');
    const sessionOf = (data, id) => data.sessions.find((s) => s.sessionId === id);
    const main1 = sessionOf(first, 'sess-1');
    assert.deepEqual([main1.cwd, main1.projectDir, main1.headless], ['/home/me/app', '-home-me-app', false]);
    const day = main1.days['2026-11-18'];
    assert.deepEqual(day.stretches, [20 * MIN]);
    // 進行中の指示の区間も done として日に入る
    assert.deepEqual(day.runs, [[20 * MIN, RUN_ENDS.indexOf('done')]]);
    // 同じ PR は最初に出たセッションでだけ数える
    const headless = sessionOf(first, 'sess-2');
    assert.equal(headless.headless, true);
    assert.equal(day.prs + headless.days['2026-11-18'].prs, 1);
    assert.deepEqual(headless.days['2026-11-11'].stretches, [MIN]);
    assert.deepEqual(first.longTurns, [
      {
        sessionId: 'sess-1',
        projectDir: '-home-me-app',
        cwd: '/home/me/app',
        headless: false,
        title: '任せた',
        startMs: BASE,
        activeMs: 20 * MIN,
        prompt: '任せた',
      },
    ]);
    assert.equal((await stat(cacheFile)).mode & 0o777, 0o600);

    // 書きかけの行は次回に回す
    const stretches = async () => sessionOf(await getAnalytics(options), 'sess-1').days['2026-11-18'].stretches;
    const line = JSON.stringify(reply(25));
    await appendFile(main, line.slice(0, 20));
    assert.deepEqual(await stretches(), [20 * MIN]);
    await appendFile(main, `${line.slice(20)}\n${JSON.stringify(prompt(30))}\n${JSON.stringify(reply(31))}\n`);
    assert.deepEqual(await stretches(), [25 * MIN, MIN]);
  });

  it('スキルの標本を呼んだ日に置き、始まった時刻を含むスキルにサブエージェントの分を足す', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-analytics-'));
    const dir = join(root, 'projects');
    const subDir = join(dir, '-p', 'sess-1', 'subagents');
    await mkdir(subDir, { recursive: true });
    const spent = (min, id, content) =>
      reply(min, { id, model: 'm', usage: { input_tokens: 10, output_tokens: 2 }, content });
    await writeFile(
      join(dir, '-p', 'sess-1.jsonl'),
      jsonl([
        prompt(0),
        spent(1, 'r1', [{ type: 'tool_use', id: 's', name: 'Skill', input: { skill: 'review' } }]),
        spent(2, 'r2', [{ type: 'tool_use', id: 'a', name: 'Agent', input: {} }]),
        result(9, 'a'),
        prompt(10, '次'),
      ]),
    );
    await writeFile(join(subDir, 'agent-1.jsonl'), jsonl([prompt(3, 'タスク'), spent(4, 'x1'), spent(5, 'x2')]));
    // スキルの外で始まったサブエージェントは足さない
    await writeFile(join(subDir, 'agent-2.jsonl'), jsonl([prompt(11, 'タスク'), spent(12, 'y1')]));
    const data = await getAnalytics({
      dir,
      cacheFile: join(root, 'c.json'),
      activityCacheFile: join(root, 'a.json'),
      now: BASE + 60 * MIN,
    });
    const session = data.sessions.find((s) => s.sessionId === 'sess-1');
    // [名前, 人が打ったか, トークン, 出力, 連続稼働, サブエージェント数, ツール数, 滞留]
    assert.deepEqual(session.days['2026-11-18'].skillCosts, [['review', 0, 12 + 24, 2 + 4, 8 * MIN, 1, 1, 0]]);
  });

  it('__proto__ や constructor という名前のスキルで prototype を書き換えない', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-analytics-'));
    const dir = join(root, 'projects');
    await mkdir(join(dir, '-p'), { recursive: true });
    const names = ['__proto__', 'constructor', 'commit'];
    await writeFile(
      join(dir, '-p', 'sess-1.jsonl'),
      jsonl([prompt(0), ...names.map((skill, i) => call(1, `s${i}`, 'Skill', { skill }))]),
    );
    const data = await getAnalytics({
      dir,
      cacheFile: join(root, 'c.json'),
      activityCacheFile: join(root, 'a.json'),
      now: BASE + 60 * MIN,
    });
    const polluted = [Object.hasOwn(Object.prototype, 1), Object.hasOwn(Object, 1)];
    delete Object.prototype[1];
    delete Object[1];
    assert.deepEqual(polluted, [false, false]);
    assert.deepEqual(data.sessions[0].days['2026-11-18'].skills, { commit: [0, 1] });
  });

  it('MCP ツールの呼び出しをツール名ごとに数える（サブエージェントの分も親に足す）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-analytics-'));
    const dir = join(root, 'projects');
    const sub = join(dir, '-p', 'sess-1', 'subagents');
    await mkdir(sub, { recursive: true });
    await writeFile(
      join(dir, '-p', 'sess-1.jsonl'),
      jsonl([
        prompt(0),
        call(1, 'a', 'mcp__datadog__search_logs'),
        call(2, 'b', 'mcp__datadog__search_logs'),
        call(3, 'c', 'Bash'),
      ]),
    );
    await writeFile(join(sub, 'agent-x.jsonl'), jsonl([prompt(1), call(4, 'd', 'mcp__claude_ai_X__run')]));
    const data = await getAnalytics({
      dir,
      cacheFile: join(root, 'c.json'),
      activityCacheFile: join(root, 'a.json'),
      now: BASE + 60 * MIN,
    });
    // ツールの種類別の回数（調査・編集・Bash・MCP・サブエージェント・その他）。サブエージェントの分も親に足す
    assert.deepEqual(data.sessions[0].days['2026-11-18'].tools, [0, 0, 1, 3, 0, 0]);
    assert.deepEqual(data.sessions[0].days['2026-11-18'].mcp, {
      mcp__datadog__search_logs: 2,
      mcp__claude_ai_X__run: 1,
    });
  });

  it('サブエージェントのトークンと稼働は親のセッションに足す', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-analytics-'));
    const dir = join(root, 'projects');
    const sub = join(dir, '-p', 'sess-1', 'subagents');
    await mkdir(sub, { recursive: true });
    const used = (min, id) => ({ ...reply(min, { id, model: 'm', usage: { input_tokens: 5 } }), requestId: id });
    await writeFile(
      join(dir, '-p', 'sess-1.jsonl'),
      jsonl([{ ...prompt(0), entrypoint: 'sdk-cli', cwd: '/w/p' }, used(1, 'a')]),
    );
    await writeFile(join(sub, 'agent-x.jsonl'), jsonl([{ ...prompt(1), cwd: '/w/other' }, used(3, 'b')]));
    const data = await getAnalytics({
      dir,
      cacheFile: join(root, 'c.json'),
      activityCacheFile: join(root, 'a.json'),
      now: BASE + 60 * MIN,
    });
    assert.equal(data.sessions.length, 1);
    const [session] = data.sessions;
    assert.deepEqual([session.cwd, session.headless], ['/w/p', true]);
    assert.deepEqual(session.days['2026-11-18'].models, { m: 10 });
    // 平均コンテキストと最初の指示は本体のものだけ
    assert.deepEqual(session.days['2026-11-18'].context, [5, 1]);
    assert.deepEqual(session.firstPrompt, [3, false]);
    const { activeMs, subagentMs, advisorMs } = session.days['2026-11-18'];
    assert.deepEqual([activeMs, subagentMs, advisorMs], [3 * MIN, 2 * MIN, 0]);
  });

  it('長く走れた指示にタイトルを付ける（/rename → 自動 → 最初の指示）', async () => {
    const titleOf = async (...extra) => {
      const root = await mkdtemp(join(tmpdir(), 'cb-analytics-'));
      const dir = join(root, 'projects');
      await mkdir(join(dir, '-p'), { recursive: true });
      const long = [prompt(0), reply(9), reply(18)];
      await writeFile(join(dir, '-p', 'sess-1.jsonl'), jsonl([...long, ...extra]));
      const options = { dir, cacheFile: join(root, 'c.json'), activityCacheFile: join(root, 'a.json') };
      return (await getAnalytics(options)).longTurns.map((turn) => turn.title);
    };
    const ai = (aiTitle) => ({ type: 'ai-title', aiTitle });
    const custom = (customTitle) => ({ type: 'custom-title', customTitle });
    assert.deepEqual(await titleOf(), ['直して']);
    assert.deepEqual(await titleOf(ai('古い'), ai('自動'), ai('')), ['自動']);
    assert.deepEqual(await titleOf(custom('付けた\n名前'), ai('自動')), ['付けた 名前']);
    assert.deepEqual(await titleOf(ai('自動'), custom('付けた'), custom('')), ['自動']);
    // 子セッションの名前（`<親8>/<子タイトル>`）は子タイトルだけにする
    assert.deepEqual(await titleOf(custom('abcdef12/子のタイトル')), ['子のタイトル']);
  });
});
