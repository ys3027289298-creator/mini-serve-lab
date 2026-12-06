import crypto from 'node:crypto';

// 请求签名：链路式签头、字段选择、跳过规则
export function signHeaders(headers, { include = ['host', 'content-type', 'date'] } = {}) {
  // 头名在 HTTP 里是大小写不敏感的，先归一化再取值，
  // 否则传进来的 Host 会因为查不到 host 而被忽略。
  const lower = {};
  for (const [k, v] of Object.entries(headers ?? {})) lower[String(k).toLowerCase()] = v;
  const lines = include
    .map((k) => [k.toLowerCase(), lower[k.toLowerCase()]])
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${String(v).trim()}`);
  return lines.join('\n');
}

// 帧：多个签名值用逗号分隔，按注册顺序验证，任一通过即可
export function splitSigs(header) {
  return String(header ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

// 跳过：有些头会被中间层改写，参与签名会因为改写而验不过
export function shouldSkip(name, { skip = ['connection', 'x-forwarded-for'] } = {}) {
  return skip.includes(String(name).toLowerCase());
}

// 覆盖检查：签名里没包含的头，中间层可以随便改，要确保关键头都签了
export function coverage(signed, required = ['host', 'date']) {
  const s = new Set(signed.map((x) => x.toLowerCase()));
  const missing = required.filter((r) => !s.has(r));
  return { complete: missing.length === 0, missing };
}

// 长度：签名头本身不能太长，否则某些代理会拒绝
export function tooLong(value, { max = 4096 } = {}) {
  return String(value ?? '').length > max;
}

// ---- 规范化：每一步的编码规则都写死，不依赖任何库的默认行为 ----

// RFC 3986 非保留字符原样输出，其余一律按 UTF-8 字节百分号编码、十六进制大写。
// 空格因此固定是 %20（不会出现 +），中文固定是大写的 %E4%B8%AD 而不是 %e4%b8%ad。
const UNRESERVED = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~',
);
export function percentEncode(value) {
  const bytes = new TextEncoder().encode(String(value));
  let out = '';
  for (const b of bytes) {
    const c = String.fromCharCode(b);
    out += UNRESERVED.has(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

// 按 UTF-8 字节序比较，而不是 localeCompare 的字典序。
// 字典序受 locale 影响（中文按拼音排），字节序只看编码，两端实现必然一致。
export function compareBytes(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return x.length - y.length;
}

// 解析原始 query 串：在「解码后的值」上做规范化，再用 percentEncode 重新编码，
// 这样对方传来的 +、%20、小写百分号在这一步全部被抹平。
// 按 RFC 3986 处理：+ 是字面加号（不是空格），要表达空格得传 %20。
export function parseQuery(raw) {
  const s = String(raw ?? '');
  if (!s) return [];
  return s.replace(/^#/, '').split('&').filter(Boolean).map((pair) => {
    const i = pair.indexOf('=');
    const k = i < 0 ? pair : pair.slice(0, i);
    const v = i < 0 ? '' : pair.slice(i + 1);
    return [decodeURIComponent(k), decodeURIComponent(v)];
  });
}

function toEntries(query) {
  if (query === undefined || query === null) return [];
  if (typeof query === 'string') return parseQuery(query);
  if (Array.isArray(query)) return query.map(([k, v]) => [String(k), String(v)]);
  return Object.entries(query).map(([k, v]) => [String(k), String(v)]);
}

// 同名参数保留为多条；先按编码后的键排、键相同再按编码后的值排，
// 整条比较而不是只比键，保证同名参数的相对顺序也是确定的。
export function canonicalParams(query) {
  const encoded = toEntries(query).map(([k, v]) => [percentEncode(k), percentEncode(v)]);
  return encoded
    .sort(([ka, va], [kb, vb]) => compareBytes(ka, kb) || compareBytes(va, vb))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

// 规范化串 = 方法 + 路径 + 排序后的参数 + 原样请求体，四段用换行连接。
// 同一段原文算两次必须得到同一个串（幂等），这是跨语言可复现的前提。
export function canonicalRequest(method, path, query, body) {
  return [
    String(method).toUpperCase(),
    String(path ?? ''),
    canonicalParams(query),
    String(body ?? ''),
  ].join('\n');
}

// HMAC 签名：规范化串确定之后，签名算法本身反而没有歧义，照文档实现即可。
export function hmacSign(secret, canonical, { algo = 'sha256' } = {}) {
  return crypto.createHmac(algo, String(secret)).update(canonical).digest('hex');
}

export function hmacVerify(secret, canonical, signature, { algo = 'sha256' } = {}) {
  const expected = hmacSign(secret, canonical, { algo });
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature ?? ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
