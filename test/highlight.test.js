import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { highlightParts } from '../client/src/utils/highlight.js';

const marked = (text, query) =>
  highlightParts(text, query)
    .map((p) => (p.hit ? `[${p.text}]` : p.text))
    .join('');

describe('highlightParts', () => {
  it('語に当たった部分だけを分け、大文字小文字は区別しない', () => {
    assert.equal(marked('DuckDB と SQLite', 'duckdb sqlite'), '[DuckDB] と [SQLite]');
  });
  it('長い語を優先する', () => assert.equal(marked('検索結果の検索', '検索 検索結果'), '[検索結果]の[検索]'));
  it('正規表現の記号は文字として扱う', () => assert.equal(marked('a.b axb (x)', 'a.b (x)'), '[a.b] axb [(x)]'));
  it('語が無ければ全体、本文が無ければ空', () => {
    assert.deepEqual(highlightParts('abc', '  '), [{ text: 'abc', hit: false }]);
    assert.deepEqual(highlightParts('', 'a'), []);
    assert.deepEqual(highlightParts('abc', undefined), [{ text: 'abc', hit: false }]);
  });
});
