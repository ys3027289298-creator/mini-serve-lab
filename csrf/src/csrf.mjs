
// 跨站防护：令牌生成、双提交、来源校验、例外路径
export function createToken(hash, seed) {
  return hash(String(seed) + '|csrf');
}

// 双提交：cookie 里的令牌要和请求头里的一致
export function doubleSubmit(cookieToken, headerToken) {
  if (!cookieToken || !headerToken) return { ok: false, reason: 'missing' };
  if (cookieToken.length !== headerToken.length) return { ok: false, reason: 'mismatch' };
  let diff = 0;
  for (let i = 0; i < cookieToken.length; i++) diff |= cookieToken.charCodeAt(i) ^ headerToken.charCodeAt(i);
  return diff === 0 ? { ok: true } : { ok: false, reason: 'mismatch' };
}

// 来源校验：同源的才放行，没有来源头的（比如直接请求）按策略处理
export function checkOrigin(origin, host, { allowMissing = false } = {}) {
  if (!origin) return allowMissing ? { ok: true, reason: 'no_origin_allowed' } : { ok: false, reason: 'no_origin' };
  try {
    return new URL(origin).host === host ? { ok: true } : { ok: false, reason: 'cross_origin' };
  } catch { return { ok: false, reason: 'bad_origin' }; }
}

// 只有改变状态的方法需要校验，读方法不该被拦
export function needsProtection(method) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());
}

// 例外：回调类接口不能带令牌，靠签名验证而不是靠令牌
export function isExempt(path, exempt = []) {
  return exempt.some((p) => path === p || path.startsWith(p.replace(/\/$/, '') + '/'));
}
