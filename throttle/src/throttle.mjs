
// 节流：令牌桶、按用户、突发额度、拒绝策略
export function createBucket({ rate = 10, burst = 20, now = () => Date.now() } = {}) {
  const buckets = new Map();
  return {
    take(key, cost = 1) {
      const t = now();
      const b = buckets.get(key) ?? { tokens: burst, at: t };
      const refill = (t - b.at) / 1000 * rate;
      b.tokens = Math.min(burst, b.tokens + refill);
      b.at = t;
      if (b.tokens < cost) {
        buckets.set(key, b);
        return { ok: false, left: b.tokens, retryAfterMs: Math.ceil((cost - b.tokens) / rate * 1000) };
      }
      b.tokens -= cost;
      buckets.set(key, b);
      return { ok: true, left: b.tokens };
    },
    reset() { buckets.clear(); },
    get size() { return buckets.size; },
  };
}

// 按用户：节流的键要包含用户，不能全局一个桶，否则一个人能把所有人拖垮
export function userKey(req) {
  return String(req.userId ?? req.ip ?? "anon");
}

// 突发：短时间内的突发要允许，否则正常用户的首屏会失败
export function allowBurst(bucket, key) {
  const r = bucket.take(key, 1);
  return r.ok ? { ok: true } : { ok: false, retryAfterMs: r.retryAfterMs };
}

// 拒绝：拒绝时要给出重试时间，不能只说太频繁
export function rejectResponse(result) {
  return {
    status: 429,
    headers: { "retry-after": String(Math.ceil(result.retryAfterMs / 1000)) },
  };
}
