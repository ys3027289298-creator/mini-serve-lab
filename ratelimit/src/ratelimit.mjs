
// 限流：令牌桶与滑动窗口，返回剩余与重试等待
export function tokenBucket({ capacity, refillPerSec, now = () => Date.now() }) {
  let tokens = capacity;
  let last = now();
  return {
    take(n = 1) {
      const t = now();
      tokens = Math.min(capacity, tokens + ((t - last) / 1000) * refillPerSec);
      last = t;
      if (tokens >= n) { tokens -= n; return { ok: true, left: Math.floor(tokens) }; }
      const need = n - tokens;
      return { ok: false, left: Math.floor(tokens), retryAfterMs: Math.ceil((need / refillPerSec) * 1000) };
    },
    peek() { return tokens; },
  };
}

export function slidingWindow({ limit, windowMs, now = () => Date.now() }) {
  const hits = [];
  return {
    take() {
      const t = now();
      while (hits.length && t - hits[0] >= windowMs) hits.shift();
      if (hits.length < limit) { hits.push(t); return { ok: true, left: limit - hits.length }; }
      const retryAfterMs = windowMs - (t - hits[0]);
      return { ok: false, left: 0, retryAfterMs };
    },
    count() { return hits.length; },
  };
}
