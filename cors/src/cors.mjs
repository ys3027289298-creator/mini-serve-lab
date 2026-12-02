
// 跨域：来源匹配、预检、凭据、通配符限制
export function matchOrigin(origin, allowed) {
  if (!origin) return false;
  for (const a of allowed) {
    if (a === '*') return true;
    if (a === origin) return true;
    // 子域通配：*.a.com 只匹配一级
    if (a.startsWith('*.')) {
      const suffix = a.slice(1);
      if (origin.endsWith(suffix)) {
        const prefix = origin.slice(0, origin.length - suffix.length);
        if (prefix && !prefix.includes('.')) return true;
      }
    }
  }
  return false;
}

// 但带凭据时不能用 *，浏览器会拒绝，所以要回显具体来源
export function headers(origin, { allowed = [], methods = ['GET'], credentials = false, maxAge = 600 } = {}) {
  if (!matchOrigin(origin, allowed)) return {};
  const allowOrigin = credentials ? origin : (allowed.includes('*') ? '*' : origin);
  const h = {
    'access-control-allow-origin': allowOrigin,
    'access-control-allow-methods': methods.join(', '),
  };
  if (credentials) h['access-control-allow-credentials'] = 'true';
  if (!credentials) h['access-control-max-age'] = String(maxAge);
  return h;
}

// 预检：非简单请求才需要，简单请求直接放
export function needsPreflight(method, requestHeaders) {
  const simple = ['GET', 'HEAD', 'POST'];
  const simpleHeaders = ['accept', 'accept-language', 'content-language', 'content-type'];
  if (!simple.includes(String(method).toUpperCase())) return true;
  return (requestHeaders ?? []).some((h) => !simpleHeaders.includes(String(h).toLowerCase()));
}

// 凭据与通配符不能共存，配错会被浏览器静默拒绝
export function validateConfig({ allowed, credentials }) {
  if (credentials && allowed.includes('*')) return { ok: false, reason: 'wildcard_with_credentials' };
  return { ok: true };
}
