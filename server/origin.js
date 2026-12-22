import { isIP } from 'net';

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

// Host がこのブリッジを指す名前か。DNS リバインディング（攻撃者のドメインの向き先を 127.0.0.1 に変える）では
// Origin と Host が同じ攻撃者のドメインになり、isCrossOrigin() を通ってしまうので、Host 自体も確かめる。
// IP アドレスは DNS を引かないので、すり替えられない。extraHost は待ち受けに指定した名前（CLAUDE_BRIDGE_HOST）
export function isAllowedHost(host, extraHost) {
  let hostname;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  if (hostname === 'localhost' || isIP(hostname.replace(/^\[|\]$/g, ''))) return true;
  return Boolean(extraHost) && hostname === extraHost.toLowerCase();
}
