// text を検索語で区切り、[{text, hit}] にする（hit は語に当たった部分）。語は空白区切り・大文字小文字は区別しない
export function highlightParts(text, query) {
  if (!text) return [];
  const terms = [...new Set((query || '').split(/\s+/).filter(Boolean))]
    // 長い語から当てる（「検索」と「検索結果」が両方あるとき短い方で切らない）
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (terms.length === 0) return [{ text, hit: false }];
  // 括弧で囲んだ正規表現で split すると、奇数番目が当たった部分になる
  return text
    .split(new RegExp(`(${terms.join('|')})`, 'gi'))
    .map((part, i) => ({ text: part, hit: i % 2 === 1 }))
    .filter((part) => part.text);
}
