
// Vary 维度缓存：缓存键覆盖 URL 与所有影响响应的请求头。
// 同一个 URL 下，语言、设备类型等维度取值不同的请求各自占用一个键，互不覆盖。
// 统计同时给出请求口径命中率 hits/requests 与题面的键口径比例 有效键数/总键数。
import { buildCacheKey, normalizeDims } from "../../vary/src/vary.mjs";

// 请求口径命中率
export function hitRate(hits, requests) {
  if (!requests) return 0;
  return hits / requests;
}

// 题面式子：命中比例 = 有效键数 / 总键数
// 有效键指至少被第二个请求复用、产生过一次命中的键
export function effectiveKeyRatio(effectiveKeys, totalKeys) {
  if (!totalKeys) return 0;
  return effectiveKeys / totalKeys;
}

export function createVaryCache({ vary = "", ttlMs = 1000, now = () => Date.now() } = {}) {
  const dims = normalizeDims(vary);
  if (dims.includes("*")) {
    throw new Error("createVaryCache: Vary: * 的响应不可安全共享，不能建立维度缓存");
  }

  // 复合缓存键 -> 条目
  const entries = new Map();
  // 复合缓存键 -> 访问计数（用于键口径命中率）
  const keyStats = new Map();
  // 进行中的加载，并发同键只回源一次
  const pending = new Map();
  const counters = { requests: 0, hits: 0, misses: 0, loads: 0 };

  function requestKey(request) {
    if (typeof request === "string") return buildCacheKey(request, {}, dims);
    const url = request.url ?? request.path ?? "";
    return buildCacheKey(url, request.headers ?? {}, dims);
  }

  function touchKey(key) {
    let stat = keyStats.get(key);
    if (!stat) {
      stat = { requests: 0, hits: 0 };
      keyStats.set(key, stat);
    }
    return stat;
  }

  function startLoad(key, request, loader) {
    const promise = (async () => {
      try {
        const value = await loader(request);
        entries.set(key, { value, at: now() });
        counters.loads += 1;
        return value;
      } finally {
        pending.delete(key);
      }
    })();
    pending.set(key, promise);
    return promise;
  }

  // 返回 { value, cached, key }；cached 表示本次是否直接命中未过期条目
  async function getWithMeta(request, loader) {
    const key = requestKey(request);
    counters.requests += 1;
    const stat = touchKey(key);
    stat.requests += 1;

    const entry = entries.get(key);
    if (entry && now() - entry.at < ttlMs) {
      counters.hits += 1;
      stat.hits += 1;
      return { value: entry.value, cached: true, key };
    }

    counters.misses += 1;
    if (pending.has(key)) {
      return { value: await pending.get(key), cached: false, key };
    }
    const value = await startLoad(key, request, loader);
    return { value, cached: false, key };
  }

  function stats() {
    let effectiveKeys = 0;
    for (const stat of keyStats.values()) {
      if (stat.hits > 0) effectiveKeys += 1;
    }
    const totalKeys = keyStats.size;
    return {
      vary: dims.join(", "),
      requests: counters.requests,
      hits: counters.hits,
      misses: counters.misses,
      loads: counters.loads,
      hitRate: hitRate(counters.hits, counters.requests),
      totalKeys,
      effectiveKeys,
      keyRatio: effectiveKeyRatio(effectiveKeys, totalKeys),
      liveEntries: entries.size,
    };
  }

  return {
    varyHeader: () => dims.join(", "),
    keyFor: (request) => requestKey(request),
    get: async (request, loader) => (await getWithMeta(request, loader)).value,
    getWithMeta,
    stats,
    invalidateKey(key) {
      entries.delete(key);
    },
    invalidate(request) {
      entries.delete(requestKey(request));
    },
    size: () => entries.size,
  };
}
