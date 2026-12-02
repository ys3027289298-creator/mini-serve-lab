
// 幂等键：同键同结果，处理中要挡住并发，过期可重用
export function createStore({ ttlMs = 60_000, now = () => Date.now() } = {}) {
  const map = new Map();
  return {
    begin(key) {
      const rec = map.get(key);
      if (rec && now() - rec.at <= ttlMs) {
        if (rec.state === 'done') return { hit: true, result: rec.result };
        if (rec.state === 'running') return { hit: true, running: true };
      }
      map.set(key, { state: 'running', at: now() });
      return { hit: false };
    },
    commit(key, result) {
      map.set(key, { state: 'done', result, at: now() });
    },
    fail(key) {
      map.delete(key);
    },
    size() { return map.size; },
  };
}

// 键的指纹：方法 + 路径 + 体，防止同键不同请求
export function fingerprint(method, path, body) {
  const raw = `${method}|${path}|${JSON.stringify(body ?? null)}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16);
}
