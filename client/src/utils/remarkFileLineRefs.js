import { findFileLineRefs } from './fileLineRef.js';
import { splitTextNode as split, splitTextNodes } from './remarkInlineRefs.js';

// 地の文に裸で書かれた `path:行`（Claude Code は `file_path:line_number` の形でよく書く）を、インラインコードの
// ノードに切り出す remark プラグイン。描画は ChatView の MdCode が受け持ち、data-bare の印で「元は地の文」と分かる
// （ファイルが無ければ code ではなく素の文字に戻す）。
// react-markdown に渡すプラグインはモジュール定数にすること（作り直すと本文が毎回再マウントされる）
export function splitTextNode(node) {
  return split(node, findFileLineRefs, { 'data-bare': 'true' });
}

export function remarkFileLineRefs() {
  return (tree) => splitTextNodes(tree, splitTextNode);
}

export default remarkFileLineRefs;
