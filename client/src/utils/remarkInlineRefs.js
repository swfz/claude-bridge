// 地の文のテキストノードから参照（`path:行`・session ID）をインラインコードのノードに切り出す remark プラグインの共通部。
// コードブロック・インラインコード・リンク（ラベル）・HTML の中は触らない
const SKIP = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'html']);

// find(text) → [{start, end, raw}]。切り出したノードには hProperties を付ける。1 つも無ければ null
export function splitTextNode(node, find, hProperties) {
  const refs = find(node.value);
  if (refs.length === 0) return null;
  const out = [];
  let pos = 0;
  for (const ref of refs) {
    if (ref.start > pos) out.push({ type: 'text', value: node.value.slice(pos, ref.start) });
    out.push({ type: 'inlineCode', value: ref.raw, data: { hProperties: { ...hProperties } } });
    pos = ref.end;
  }
  if (pos < node.value.length) out.push({ type: 'text', value: node.value.slice(pos) });
  return out;
}

export function splitTextNodes(tree, split) {
  const walk = (node) => {
    if (!node.children || SKIP.has(node.type)) return;
    const next = [];
    let changed = false;
    for (const child of node.children) {
      if (child.type === 'text') {
        const parts = split(child);
        if (parts) {
          next.push(...parts);
          changed = true;
          continue;
        }
      } else {
        walk(child);
      }
      next.push(child);
    }
    if (changed) node.children = next;
  };
  walk(tree);
}
