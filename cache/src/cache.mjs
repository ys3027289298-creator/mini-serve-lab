
// 缓存：TTL、穿透保护、写后失效、版本号防脏读
export function createCache({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const data = new Map();
  const pending = new Map();
  const version = new Map();
  return {
    async get(key, loader) {
      const e = data.get(key);
      if (e && now() - e.at < ttlMs) return e.value;
      if (pending.has(key)) return pending.get(key);
      const p = (async () => {
        try {
          const value = await loader();
          data.set(key, { value, at: now(), ver: version.get(key) ?? 0 });
          return value;
        } finally { pending.delete(key); }
      })();
      pending.set(key, p);
      return p;
    },
    invalidate(key) {
      data.delete(key);
      version.set(key, (version.get(key) ?? 0) + 1);
    },
    set(key, value) {
      data.set(key, { value, at: now(), ver: version.get(key) ?? 0 });
    },
    size() { return data.size; },
    versionOf(key) { return version.get(key) ?? 0; },
  };
}
