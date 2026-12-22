import { findSessionIds } from './sessionIdRef.js';
import { splitTextNode, splitTextNodes } from './remarkInlineRefs.js';

// 地の文に裸で書かれた session ID をインラインコードのノードに切り出す remark プラグイン。
// 描画は ChatView の MdCode（data-session-id の印で「元は地の文」と分かる）
export function remarkSessionIds() {
  return (tree) => splitTextNodes(tree, (node) => splitTextNode(node, findSessionIds, { 'data-session-id': 'true' }));
}

export default remarkSessionIds;
