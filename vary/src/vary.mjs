
// 缓存的变化维度：声明、合并、匹配
export function parse(header) {
  const s = String(header ?? "").trim();
  if (!s) return [];
  if (s === "*") return ["*"];
  return s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

// 合并：多层代理各自追加维度，同一个头只能出现一次
export function merge(existing, incoming) {
  const a = parse(existing);
  const b = parse(incoming);
  if (a.includes("*") || b.includes("*")) return "*";
  const set = new Set([...a, ...b]);
  return [...set].sort().join(", ");
}

// 匹配：两个请求在这些维度上相同才能共用缓存
export function matches(varyHeader, a, b) {
  const dims = parse(varyHeader);
  if (dims.includes("*")) return false;
  for (const d of dims) {
    const va = String(a[d] ?? "");
    const vb = String(b[d] ?? "");
    if (va !== vb) return false;
  }
  return true;
}

// 覆盖：请求里没声明但响应依赖的头，也要进 vary
export function missing(varyHeader, headerNames) {
  const dims = parse(varyHeader);
  if (dims.includes("*")) return [];
  return headerNames.filter((h) => !dims.includes(String(h).toLowerCase()));
}
