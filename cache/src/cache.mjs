
// 缓存：TTL、穿透保护、写后失效、版本号防脏读
// 空结果策略：默认不缓存空值，避免一次逻辑空结果在 TTL 内被放大成持续空结果；
// 需要省查询时可打开 cacheEmpty 并给一个很短的 emptyTtlMs（由「分词错误可被容忍的时长」定）
export function createCache({
  ttlMs = 1000,
  emptyTtlMs = 5000,
  cacheEmpty = false,
  isEmpty = (v) => (Array.isArray(v) && v.length === 0) || v === '',
  now = () => Date.now(),
} = {}) {
  const data = new Map();
  const pending = new Map();
  const version = new Map();
  const put = (key, value, ttl) => data.set(key, { value, at: now(), ttl });
  return {
    async get(key, loader) {
      const e = data.get(key);
      if (e && now() - e.at < e.ttl) return e.value;
      if (pending.has(key)) return pending.get(key);
      const p = (async () => {
        try {
          const value = await loader();
          if (!isEmpty(value) || cacheEmpty) {
            put(key, value, isEmpty(value) ? emptyTtlMs : ttlMs);
          }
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
    // 可选 ttl 覆盖：某些键需要与默认 TTL 不同的存活时间
    set(key, value, { ttl = ttlMs } = {}) {
      put(key, value, ttl);
    },
    size() { return data.size; },
    versionOf(key) { return version.get(key) ?? 0; },
  };
}
