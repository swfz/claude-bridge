import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { findSessionIds, parseSessionIdCode } from '../client/src/utils/sessionIdRef.js';
import { remarkSessionIds } from '../client/src/utils/remarkSessionIds.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';

describe('parseSessionIdCode（インラインコードの中身）', () => {
  it('ID だけ・claude --resume <ID> を拾い、小文字に揃える', () => {
    for (const text of [
      A,
      ` ${A} `,
      A.toUpperCase(),
      `claude --resume ${A}`,
      `claude -r ${A}`,
      `claude --resume=${A}`,
    ]) {
      assert.equal(parseSessionIdCode(text), A, text);
    }
  });

  it('それ以外は拾わない', () => {
    for (const text of ['aaaaaaaa', `${A}.jsonl`, `/tmp/${A}`, `x ${A}`, `${A} --model opus`, `${A}0`, '', null]) {
      assert.equal(parseSessionIdCode(text), null, String(text));
    }
  });
});

describe('findSessionIds（地の文）', () => {
  const pick = (text) => findSessionIds(text).map((r) => r.raw);

  it('文中の ID を位置つきで拾う', () => {
    assert.deepEqual(pick(`${A}の続き。ID:${B}、`), [A, B]);
    assert.deepEqual(pick(`(${A}).`), [A]);
    assert.deepEqual(findSessionIds(`x ${A} y`), [{ start: 2, end: 38, raw: A }]);
  });

  it('パス・URL・ファイル名・長い語の一部は拾わない', () => {
    for (const text of [
      `/projects/${A}`,
      `https://example.com/${A}`,
      `${A}/tasks`,
      `${A}.jsonl`,
      `${A}-x`,
      `x-${A}`,
      `x${A}`,
      `${A}0`,
      '',
      null,
    ]) {
      assert.deepEqual(pick(text), [], String(text));
    }
  });
});

describe('remarkSessionIds', () => {
  it('地の文だけを切り出し、コード・リンクの中は触らない', () => {
    const link = { type: 'link', children: [{ type: 'text', value: A }] };
    const code = { type: 'inlineCode', value: A };
    const tree = {
      type: 'root',
      children: [{ type: 'paragraph', children: [{ type: 'text', value: `見て ${A} を` }, link, code] }],
    };
    remarkSessionIds()(tree);
    assert.deepEqual(tree.children[0].children, [
      { type: 'text', value: '見て ' },
      { type: 'inlineCode', value: A, data: { hProperties: { 'data-session-id': 'true' } } },
      { type: 'text', value: ' を' },
      { type: 'link', children: [{ type: 'text', value: A }] },
      { type: 'inlineCode', value: A },
    ]);
  });
});
