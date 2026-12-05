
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
