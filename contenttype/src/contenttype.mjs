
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

// —— 出口侧：声明的类型必须和实际序列化方式一致 ——
// 事故里出错分支实际写的是纯文本，响应头却照着默认值写成 application/json，
// 客户端把文本丢给 JSON 解析器，第一个字符就报错。类型只能由序列化方式决定。
export const SERIALIZER_TYPES = {
  json: "application/json",
  text: "text/plain",
};

// 序列化格式 → 真实媒体类型；传完整类型时归一化后原样认可
export function typeForFormat(format) {
  const raw = String(format ?? "").trim();
  if (!raw) throw new Error("contenttype: 缺少序列化格式");
  const key = raw.toLowerCase();
  if (SERIALIZER_TYPES[key]) return SERIALIZER_TYPES[key];
  const base = splitParams(key).type;
  if (base === "application/json" || base === "text/plain") return base;
  throw new Error(`contenttype: 未知序列化格式 "${format}"`);
}

// 取媒体类型本身，去掉参数（charset 不影响类型是否一致）
export function baseType(header) {
  return splitParams(header).type;
}

// 两个 Content-Type 是否是同一种媒体类型（忽略 charset 等参数）
export function sameType(a, b) {
  return baseType(a) === baseType(b);
}

export function isJsonContentType(header) {
  return baseType(header) === "application/json";
}

// 字符集在出口唯一统一：文本类响应一律带 charset=utf-8；
// 已经声明成别的字符集（如 gbk）的也要被出口覆盖，不能各写各的。
export function withCharset(header, charset = "utf-8") {
  const { type, params } = splitParams(header);
  const normalized = {};
  for (const [k, v] of Object.entries(params)) normalized[k.toLowerCase()] = v;
  normalized.charset = String(charset).toLowerCase();
  const extras = Object.entries(normalized)
    .filter(([k]) => k !== "charset")
    .map(([k, v]) => `${k}=${v}`);
  return [type, ...extras, `charset=${normalized.charset}`].join("; ");
}
