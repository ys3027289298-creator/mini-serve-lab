
// Webhook：签名、时间窗、重放去重、重试
export function sign(payload, secret) {
  if (!secret) return null;
  const body = JSON.stringify(payload);
  let h = 0x811c9dc5;
  const s = secret + body;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

export function createReceiver({ secret, windowMs = 300000, now = () => Date.now() } = {}) {
  const seen = new Set();
  return {
    // 校验顺序：签名 -> 时间窗 -> 去重，任何一步失败都不处理
    accept({ payload, signature, timestamp, id }) {
      if (sign(payload, secret) !== signature) return { ok: false, reason: 'bad_signature' };
      if (typeof timestamp !== 'number') return { ok: false, reason: 'bad_timestamp' };
      if (Math.abs(now() - timestamp) > windowMs) return { ok: false, reason: 'expired' };
      if (id && seen.has(id)) return { ok: false, reason: 'replayed' };
      if (id) seen.add(id);
      return { ok: true };
    },
    seenCount() { return seen.size; },
  };
}

// 发送端重试：失败按指数退避，超过次数进死信
export function createSender({ maxAttempt = 3, baseMs = 100, now = () => Date.now() } = {}) {
  return {
    plan(attempt) {
      if (attempt < 0 || attempt >= maxAttempt) return null;
      return { delay: baseMs * Math.pow(2, attempt), final: attempt === maxAttempt - 1 };
    },
    async send(fn) {
      let last;
      for (let i = 0; i < maxAttempt; i++) {
        try { return { ok: true, attempts: i + 1, value: await fn(i) }; }
        catch (e) { last = e; }
      }
      return { ok: false, attempts: maxAttempt, error: last?.message };
    },
  };
}
