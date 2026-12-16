// `/btw <質問>`（作業を止めずに横から質問する）の送信か。サーバーの server/btw-overlay.js の
// isBtwCommand と同じ決まり（先頭の空白は許す。`/btw` だけ・`/btwx` は違う）
export function isBtwText(text) {
  return typeof text === 'string' && /^\s*\/btw\s+\S/.test(text);
}
