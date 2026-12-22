// 別のサイトを開いているブラウザからの要求か（Origin が付いていて、要求先の Host と違う）。
// WebSocket は CORS の対象外で、ここで弾かないとどのサイトのページからでも /ws につなげる。
// Origin は固定値で照合しない（server.listen はホスト未指定で、localhost 以外の名前でも来る）。
// Origin が無いもの（ブラウザ以外）は通す
export function isCrossOrigin(headers = {}) {
  const { origin, host } = headers;
  if (!origin) return false;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true; // "null"（サンドボックスの iframe 等）や壊れた値
  }
}
