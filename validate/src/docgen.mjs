
// 一份 schema 同时驱动校验与文档：递归渲染成 Markdown，路径用点号、数组元素用 * 表示
function rowOf(node, path, out) {
  const ruleNames = (node.rules || []).map((r) => r.ruleName || 'rule').join(', ');
  out.push(`| ${path} | ${node.type || 'any'} | ${ruleNames} | ${node.desc || ''} |`);
  if (node.fields) {
    for (const [key, child] of Object.entries(node.fields)) rowOf(child, `${path}.${key}`, out);
  }
  if (node.items) rowOf(node.items, `${path}.*`, out);
}

export function toMarkdown(schema, title = 'Schema 文档') {
  const out = [`# ${title}`, '', '| 路径 | 类型 | 规则 | 说明 |', '| --- | --- | --- | --- |'];
  rowOf(schema, '$', out);
  return out.join('\n');
}
