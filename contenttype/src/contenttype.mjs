
// 内容类型：协商、参数解析、质量值、默认值
export function parse(header) {
  return String(header ?? "").split(",").map((s) => {
    const [type, ...params] = s.trim().split(";").map((x) => x.trim());
    let q = 1;
    for (const p of params) {
      const m = /^q=([\d.]+)$/.exec(p);
      if (m) q = parseFloat(m[1]);
    }
    return { type: type.toLowerCase(), q };
  }).filter((x) => x.type);
}

export function best(accept, available, fallback = null) {
  const wanted = parse(accept).sort((a, b) => b.q - a.q);
  for (const w of wanted) {
    if (w.q <= 0) continue;
    if (w.type === "*/*") return available[0] ?? fallback;
    const exact = available.find((a) => a.toLowerCase() === w.type);
    if (exact) return exact;
    if (w.type.endsWith("/*")) {
      const prefix = w.type.slice(0, -1);
      const hit = available.find((a) => a.toLowerCase().startsWith(prefix));
      if (hit) return hit;
    }
  }
  return fallback;
}

// 参数：字符集和边界不是类型的一部分，解析时要分开
export function splitParams(header) {
  const [type, ...rest] = String(header ?? "").split(";").map((x) => x.trim());
  const params = {};
  for (const p of rest) {
    const i = p.indexOf("=");
    if (i > 0) params[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  return { type: type.toLowerCase(), params };
}

export function hasCharset(header, charset = "utf-8") {
  const { params } = splitParams(header);
  return (params.charset ?? "").toLowerCase() === charset;
}
