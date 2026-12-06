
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

// 读取请求头：HTTP 头名大小写不敏感；headers 支持普通对象和带 get() 的 Headers 类对象
export function readHeader(headers, name) {
  if (headers == null) return undefined;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value === null || value === undefined ? undefined : value;
  }
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) return value;
  }
  return undefined;
}

// 取维度头的取值：去掉首尾空白；头缺失统一为空串，让缺头请求的键保持稳定
export function dimensionValue(headers, name) {
  const value = readHeader(headers, name);
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// 把 Vary 头字符串或维度数组规范化为小写、去重、排序的维度列表
export function normalizeDims(vary) {
  const dims = Array.isArray(vary)
    ? vary.map((d) => String(d ?? "").trim().toLowerCase()).filter(Boolean)
    : parse(vary);
  if (dims.includes("*")) return ["*"];
  return [...new Set(dims)].sort();
}

// 应用对外声明的 Vary 头值：维度声明只有应用这一个来源
export function formatVary(vary) {
  const dims = normalizeDims(vary);
  if (dims.includes("*")) return "*";
  return dims.join(", ");
}

// 缓存键式子：K = url，再拼上所有影响响应的维度头取值
// vary 可以是 Vary 头字符串或维度数组；只有声明的维度会编入键
export function buildCacheKey(url, headers = {}, vary = "") {
  const base = String(url ?? "");
  const dims = normalizeDims(vary);
  if (dims.includes("*")) {
    throw new Error("Vary: * 表示响应随未列出的因素变化，不能构造可共享的缓存键");
  }
  if (dims.length === 0) return base;
  const fingerprint = dims
    .map((d) => `${d}=${encodeURIComponent(dimensionValue(headers, d))}`)
    .join("&");
  return `${base}::vary::${fingerprint}`;
}

// 维度边界判定：把某个候选头分别取不同值交给 probe 渲染内容，
// 内容发生变化说明这个头影响响应，必须进入 Vary 与缓存键；否则它是身份或无关头，排除
export function auditDimensions(candidates, probe, samples) {
  return candidates.map((raw) => {
    const header = String(raw ?? "").trim().toLowerCase();
    const values = (samples?.[header] ?? []).map((v) => String(v));
    const contents = values.map((value) => String(probe(header, value)));
    return { header, values, changesContent: new Set(contents).size > 1 };
  });
}

// 审计后只保留内容随其变化的维度
export function contentDimensions(audit) {
  return audit.filter((item) => item.changesContent).map((item) => item.header);
}

// 单个头的边界判定：这个头取这些值时内容是否不同
export function headerChangesContent(probe, name, values) {
  const header = String(name ?? "").trim().toLowerCase();
  const contents = (values ?? []).map((value) => String(probe(header, String(value))));
  return new Set(contents).size > 1;
}

// 命中率下降超过两成（0.2）就要复查维度设计；threshold 是比例的绝对差
export const DIMENSION_REVIEW_DROP = 0.2;
// 比例由计数相除得到，小数相减有浮点误差；落在阈值 1e-9 内视为恰好等于边界
const BOUNDARY_EPS = 1e-9;

export function evaluateDimensionChange({
  baselineRatio = 0,
  currentRatio = 0,
  threshold = DIMENSION_REVIEW_DROP,
} = {}) {
  const baseline = Number(baselineRatio) || 0;
  const current = Number(currentRatio) || 0;
  const drop = baseline - current;
  return {
    baselineRatio: baseline,
    currentRatio: current,
    drop,
    relativeDrop: baseline > 0 ? drop / baseline : drop > 0 ? 1 : 0,
    threshold,
    reviewRequired: drop > threshold + BOUNDARY_EPS,
  };
}

// 比对应用声明与网关自留声明两处 Vary 的漂移
// missingAtGateway：应用声明了、网关维度表里没有（网关会按缺维度的键存，重新串内容）
// extraAtGateway：网关私自加了应用没有的维度（命中率被无谓压低）
export function declarationDrift(appVary, gatewayVary) {
  const app = new Set(normalizeDims(appVary).filter((d) => d !== "*"));
  const gateway = new Set(normalizeDims(gatewayVary).filter((d) => d !== "*"));
  const missingAtGateway = [...app].filter((d) => !gateway.has(d));
  const extraAtGateway = [...gateway].filter((d) => !app.has(d));
  return {
    consistent: missingAtGateway.length === 0 && extraAtGateway.length === 0,
    missingAtGateway,
    extraAtGateway,
  };
}

// 网关透传：直接采用应用声明的维度，网关不维护第二份维度表
export function gatewayDimensions(appVary) {
  const dims = normalizeDims(appVary);
  if (dims.includes("*")) {
    throw new Error("应用声明 Vary: *，网关无法按维度复用缓存");
  }
  return dims;
}
