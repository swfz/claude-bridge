import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildContext,
  collectLaunchModes,
  readSessionInsight,
  reconcile,
  spikeKeys,
  summarizeAgent,
  toolResultCategory,
} from '../server/session-insight.js';

const BASE = Date.UTC(2026, 11, 1, 3, 0);
const at = (s) => new Date(BASE + s * 1000).toISOString();
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

// 応答。ctx は input + cache の合計（全部 cache_read に入れる）
const reply = (s, id, ctx, out, content = [{ type: 'text', text: 'はい' }], model = 'claude-sonnet-5-5') => ({
  type: 'assistant',
  timestamp: at(s),
  requestId: id,
  message: {
    id: `m-${id}`,
    model,
    content,
    usage: { input_tokens: 0, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0, output_tokens: out },
  },
});
const human = (s, text) => ({ type: 'user', timestamp: at(s), message: { role: 'user', content: text } });
const use = (id, name) => ({ type: 'tool_use', id, name, input: {} });
const result = (s, id, text) => ({
  type: 'user',
  timestamp: at(s),
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
});
const tokensOf = (context) => Object.fromEntries(context.breakdown.map((row) => [row.key, row.tokens]));

describe('buildContext', () => {
  it('応答ごとの増分を、その間に足された行へ文字数の比で配り、合計を今の量に合わせる', () => {
    const context = buildContext([
      human(0, '最初の指示'),
      reply(1, 'r1', 1000, 50, [use('a', 'Read'), use('b', 'mcp__srv__get')]),
      result(2, 'a', 'x'.repeat(300)),
      result(2, 'b', 'y'.repeat(100)),
      { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: 'z'.repeat(9999) } },
      reply(3, 'r2', 1450, 20),
      human(4, 'つぎ'),
      { type: 'attachment', attachment: { type: 'x', content: 'abcd' } },
      reply(5, 'r3', 1500, 10),
    ]);
    // r2: 1450 − (1000 + 50) = 400 を Read 300 : MCP 100 に（会話に入らない添付は重み 0）
    // r3: 1500 − (1450 + 20) = 30 を 人の指示 2 文字 : 添付 4 文字に
    // 固定部分は最初の応答 1000 から、その前の指示 5 文字 × このセッションの比（430 / 406）を引いた 995
    assert.deepEqual(tokensOf(context), {
      固定部分: 995,
      'ツールの結果: Read': 300,
      'MCP: srv': 100,
      'Claude の応答': 70,
      '添付・リマインダー': 20,
      人の指示: 15,
    });
    assert.equal(
      context.breakdown.reduce((sum, row) => sum + row.tokens, 0),
      1500,
    );
    assert.deepEqual(
      context.trend.map(([, tokens]) => tokens),
      [1000, 1450, 1500],
    );
    assert.equal(context.current.contextTokens, 1500);
  });

  it('同じ応答の続きの行は 1 回に数え、出力は最後の値を使う', () => {
    const context = buildContext([reply(0, 'r1', 1000, 5), reply(0.5, 'r1', 1000, 40), reply(1, 'r2', 1100, 0)]);
    assert.deepEqual(tokensOf(context), { 固定部分: 1000, 'Claude の応答': 40, 'その他（推定できない分）': 60 });
    assert.equal(context.trend.length, 2);
  });

  it('前の会話を引き継いで始まったセッションでは、コンパクト直後の量から固定部分を見積もる', () => {
    const summary = { type: 'user', isCompactSummary: true, message: { content: 's'.repeat(200) } };
    const context = buildContext([
      reply(0, 'r1', 9000, 0),
      result(1, 'x', 'r'.repeat(1000)),
      reply(2, 'r2', 10000, 0),
      { type: 'system', subtype: 'compact_boundary', timestamp: at(3) },
      { ...summary, timestamp: at(3) },
      reply(4, 'r3', 1500, 0),
    ]);
    // 比は 1000 / 1000 = 1。コンパクト直後 1500 − 要約 200 = 1300 が最小
    assert.deepEqual(tokensOf(context), { 固定部分: 1300, 圧縮の要約: 200 });
  });

  it('自動コンパクトの後は数え直し、固定部分を超えた分を要約に入れる', () => {
    const context = buildContext([
      reply(0, 'r1', 1000, 0),
      result(1, 'x', 'big'),
      reply(2, 'r2', 5000, 0),
      { type: 'system', subtype: 'compact_boundary', timestamp: at(3) },
      { type: 'user', timestamp: at(3), isCompactSummary: true, message: { content: '要約' } },
      reply(4, 'r3', 1300, 0),
    ]);
    assert.equal(context.compactions, 1);
    assert.deepEqual(tokensOf(context), { 固定部分: 1000, 圧縮の要約: 300 });
  });

  it('一時的に跳ね上がった応答は外す', () => {
    const records = [reply(0, 'r1', 1000, 0), reply(1, 'r2', 2100, 0), reply(2, 'r3', 1050, 0)];
    assert.deepEqual([...spikeKeys(records)], ['r2']);
    assert.deepEqual(
      buildContext(records).trend.map(([, tokens]) => tokens),
      [1000, 1050],
    );
  });

  it('/branch の複製は数えず、応答が無ければ null', () => {
    assert.equal(buildContext([{ ...reply(0, 'r1', 1000, 0), forkedFrom: { sessionId: 'p' } }]), null);
    assert.equal(buildContext([human(0, 'やって')]), null);
  });
});

describe('reconcile', () => {
  it('推定が実測を超えたら固定部分以外を縮め、固定部分は実測を超えない', () => {
    const rows = reconcile(
      100,
      new Map([
        ['a', 30],
        ['b', 10],
        ['zero', 0],
      ]),
      120,
    );
    assert.deepEqual(rows, [
      { key: '固定部分', tokens: 100 },
      { key: 'a', tokens: 15 },
      { key: 'b', tokens: 5 },
    ]);
    assert.deepEqual(reconcile(100, new Map([['a', 5]]), 80), [{ key: '固定部分', tokens: 80 }]);
  });
});

describe('toolResultCategory', () => {
  it('サブエージェントの報告・MCP のサーバー・不明をまとめる', () => {
    assert.equal(toolResultCategory('Agent'), 'サブエージェントの報告');
    assert.equal(toolResultCategory('mcp__plugin_slack_slack__send'), 'MCP: plugin_slack_slack');
    assert.equal(toolResultCategory('mcp__odd'), 'MCP: odd');
    assert.equal(toolResultCategory(undefined), 'ツールの結果（不明）');
    assert.equal(toolResultCategory('Bash'), 'ツールの結果: Bash');
  });
});

describe('summarizeAgent', () => {
  it('区間・一番多いモデル・応答の回数・コンテキストの平均と最大', () => {
    const stats = summarizeAgent([
      human(0, 'タスク'),
      reply(10, 'a', 20_000, 5, [use('t1', 'Read'), use('t2', 'Read')]),
      reply(10.5, 'a', 20_000, 40, [use('t3', 'Bash')]),
      {
        type: 'user',
        timestamp: at(15),
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't3', is_error: true, content: 'x' },
            { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          ],
        },
      },
      reply(20, 'b', 60_000, 10),
      reply(30, 'c', 100_000, 0, undefined, 'claude-haiku-5-5'),
      { type: 'user', timestamp: 'broken', message: { content: 'x' } },
    ]);
    assert.deepEqual(stats, {
      startMs: BASE,
      endMs: BASE + 30_000,
      model: 'claude-sonnet-5-5',
      turns: 3,
      // 同じ応答の続きの行は出力の大きい方だけ（a は 40）
      tokens: { input: 0, cacheRead: 180_000, cacheCreation: 0, output: 50 },
      tools: [
        ['Read', 2],
        ['Bash', 1],
      ],
      toolErrors: 1,
      avgContextPct: 30,
      maxContextPct: 50,
    });
    assert.deepEqual(summarizeAgent([]), {
      startMs: null,
      endMs: null,
      model: '',
      turns: 0,
      tokens: { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
      tools: [],
      toolErrors: 0,
      avgContextPct: null,
      maxContextPct: null,
    });
  });
});

describe('collectLaunchModes', () => {
  it('結果の isAsync を優先し、結果が無ければ呼び出しの run_in_background で補う', () => {
    const call = (id, input) => reply(0, `r-${id}`, 1000, 0, [{ type: 'tool_use', id, name: 'Agent', input }]);
    const modeOf = collectLaunchModes([
      [
        call('t-bg', { run_in_background: true }),
        { type: 'user', toolUseResult: { agentId: 'bg', isAsync: true } },
        call('t-fg', {}),
        { type: 'user', toolUseResult: { agentId: 'fg', totalDurationMs: 10 } },
        call('t-running', {}),
        { type: 'user', toolUseResult: 'text' },
      ],
      [call('t-nested', { run_in_background: true })],
    ]);
    assert.equal(modeOf('bg', 't-bg'), true);
    assert.equal(modeOf('fg', 'other'), false);
    assert.equal(modeOf('running', 't-running'), false);
    assert.equal(modeOf('nested', 't-nested'), true);
    assert.equal(modeOf('unknown', null), null);
    assert.equal(modeOf('unknown', 't-none'), null);
  });
});

describe('readSessionInsight', () => {
  it('本体とサブエージェントの JSONL を読み、開始順に並べる', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-insight-'));
    const dir = join(root, '-p', 's1', 'subagents');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(root, '-p', 's1.jsonl'),
      jsonl([
        human(0, 'やって'),
        reply(1, 'r1', 1000, 0, [{ type: 'tool_use', id: 't0', name: 'Agent', input: {} }]),
        { type: 'user', toolUseResult: { agentId: 'early', totalDurationMs: 5 } },
      ]) + '{broken\n',
    );
    const meta = (agentType, toolUseId, parentAgentId) =>
      JSON.stringify({ agentType, description: `${agentType} の仕事`, toolUseId, parentAgentId });
    await writeFile(join(dir, 'agent-late.meta.json'), meta('reviewer', 't1', 'early'));
    await writeFile(join(dir, 'agent-late.jsonl'), jsonl([human(50, 'x'), reply(60, 'a', 1000, 0)]));
    await writeFile(join(dir, 'agent-early.meta.json'), meta('general-purpose', null));
    await writeFile(
      join(dir, 'agent-early.jsonl'),
      jsonl([
        human(5, 'x'),
        reply(9, 'b', 1000, 0, [{ type: 'tool_use', id: 't1', name: 'Agent', input: { run_in_background: true } }]),
      ]),
    );
    await writeFile(join(dir, 'agent-nofile.meta.json'), meta('ghost', null));
    const insight = await readSessionInsight({ projectDir: '-p', sessionId: 's1', projectsDir: root });
    assert.deepEqual(
      insight.subagents.map((a) => [
        a.agentId,
        a.agentType,
        a.status,
        a.turns,
        a.startMs === null,
        a.parentAgentId,
        a.background,
      ]),
      [
        // 前景（結果に isAsync が無い）。孫の背景は親のサブエージェントの JSONL の呼び出しから
        ['early', 'general-purpose', 'completed', 1, false, null, false],
        ['late', 'reviewer', 'running', 1, false, 'early', true],
        ['nofile', 'ghost', 'completed', 0, true, null, null],
      ],
    );
    assert.equal(insight.context.current.contextTokens, 1000);

    const empty = await readSessionInsight({ projectDir: '-p', sessionId: 'missing', projectsDir: root });
    assert.deepEqual(empty, { subagents: [], context: null });
  });
});
