
// 摘要与签名：时间窗、重放防护、规范化、密钥版本
export function canonical(method, path, query, body) {
  const q = Object.entries(query ?? {}).sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return [String(method).toUpperCase(), path, q, String(body ?? '')].join('\n');
}

// 时间窗：太旧或太新都拒绝，窗口宽度由「两端时钟偏差」定
export function fresh(ts, now, { windowMs = 300000 } = {}) {
  const d = now - ts;
  if (d > windowMs) return { ok: false, reason: 'too_old', skew: d };
  if (d < -windowMs) return { ok: false, reason: 'too_new', skew: d };
  return { ok: true, skew: d };
}

// 重放：同一个签名只能成功一次，缓存要覆盖整个时间窗
export function createNonceStore({ ttlMs = 600000 } = {}) {
  const seen = new Map();
  return {
    use(nonce, now) {
      const at = seen.get(nonce);
      if (at !== undefined && now - at < ttlMs) return { ok: false, reason: 'replay' };
      seen.set(nonce, now);
      return { ok: true };
    },
    // 清理过期条目，否则内存会一直涨
    sweep(now) {
      let n = 0;
      for (const [k, at] of seen) if (now - at >= ttlMs) { seen.delete(k); n++; }
      return n;
    },
    get size() { return seen.size; },
  };
}

// 密钥版本：签名要带版本，否则轮换期间验证方不知道用哪个密钥
export function verifyOrder(sig) {
  const m = /^v(\d+):/.exec(String(sig ?? ''));
  return m ? { version: +m[1], body: sig.slice(m[0].length) } : { version: 0, body: String(sig ?? '') };
}
