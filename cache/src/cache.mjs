
// 缓存：TTL、穿透保护、写后失效、版本号防脏读、按校验标记回源
//
// 关键点：缓存层如果只按「自己记录的缓存时间」判断新鲜度，会出现
// 「过期但内容没变 -> 回源 -> 服务端 304 -> 缓存层不更新时间戳 -> 下次再回源」
// 的循环。回源拿到 304 时，缓存层必须把条目的时间戳（和可能的新标记）更新掉。
export function createCache({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const data = new Map();
  const pending = new Map();
  const version = new Map();
  const stats = { hits: 0, misses: 0, revalidations: 0, notModified: 0, refreshed: 0 };

  const isFresh = (e) => e && now() - e.at < ttlMs;
  const touch = (e, { etag, at = now() } = {}) => {
    e.at = at;
    if (etag !== undefined) e.etag = etag;
    e.revalidatedAt = at;
    return e;
  };

  return {
    async get(key, loader) {
      const e = data.get(key);
      if (isFresh(e)) { stats.hits++; return e.value; }
      stats.misses++;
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

    // 带校验标记的读取：过期时先回源询问，304 只刷新时间戳、复用旧 body
    // revalidate(entry) 返回：
    //   { notModified: true, etag }        -> 304，内容未变
    //   { value, etag }                    -> 200，内容已变
    //   { notModified: false } / undefined -> 视为需要重新加载
    async getWithRevalidation(key, { load, revalidate, etag } = {}) {
      const e = data.get(key);
      if (isFresh(e)) { stats.hits++; return e.value; }
      if (e && typeof revalidate === 'function') {
        stats.misses++;
        stats.revalidations++;
        if (pending.has(key)) return pending.get(key);
        const p = (async () => {
          try {
            const result = await revalidate(e);
            if (result && result.notModified) {
              stats.notModified++;
              // 这是修复点：304 也要更新时间戳，否则下一轮还会回源
              touch(e, { etag: result.etag });
              stats.refreshed++;
              return e.value;
            }
            const value = result && 'value' in result ? result.value : await load?.();
            const ver = version.get(key) ?? 0;
            data.set(key, { value, at: now(), ver, etag: result?.etag });
            return value;
          } finally { pending.delete(key); }
        })();
        pending.set(key, p);
        return p;
      }
      stats.misses++;
      if (pending.has(key)) return pending.get(key);
      const p = (async () => {
        try {
          const value = await load();
          data.set(key, { value, at: now(), ver: version.get(key) ?? 0, etag });
          return value;
        } finally { pending.delete(key); }
      })();
      pending.set(key, p);
      return p;
    },

    // 给反向缓存/网关用：上游返回 304 时，让它刷新该条目的时间戳与标记
    markNotModified(key, etag) {
      const e = data.get(key);
      if (!e) return false;
      touch(e, { etag });
      stats.notModified++;
      stats.refreshed++;
      return true;
    },

    invalidate(key) {
      data.delete(key);
      version.set(key, (version.get(key) ?? 0) + 1);
    },
    set(key, value, opts = {}) {
      const e = { value, at: now(), ver: version.get(key) ?? 0, etag: opts.etag };
      data.set(key, e);
      return e;
    },
    // 只读查看，测试和排查用
    entryOf(key) {
      const e = data.get(key);
      return e ? { ...e } : null;
    },
    etagOf(key) { return data.get(key)?.etag; },
    stats() { return { ...stats }; },
    size() { return data.size; },
    versionOf(key) { return version.get(key) ?? 0; },
  };
}
