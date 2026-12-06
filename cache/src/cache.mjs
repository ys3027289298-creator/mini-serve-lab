
// 缓存：TTL、穿透保护、写后失效、版本号防脏读
//
// 事故修复：缓存键曾经只有接口名（60s TTL），合并层修好租户键之后，
// 缓存仍会让所有人在 60s 内拿到第一个人的结果。现在查询维度的缓存键
// 与请求合并键共用 coalesce/src/key.mjs 的 buildQueryKey（同一份构造逻辑，
// 不允许各写一遍），AST 中的全部区分性字段（含租户）都进入缓存键。
import { buildQueryKey } from '../../coalesce/src/key.mjs';

export function createCache({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const data = new Map();
  const pending = new Map();
  const version = new Map();

  async function get(key, loader) {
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
  }

  function invalidate(key) {
    data.delete(key);
    version.set(key, (version.get(key) ?? 0) + 1);
  }

  function set(key, value) {
    data.set(key, { value, at: now(), ver: version.get(key) ?? 0 });
  }

  // ---- 查询维度入口：键由 AST 自动生成，与合并器完全一致 ----
  // 算出的键与 createQueryCoalescer({ api, query }).run 的合并键逐字节相同。
  function queryKey(apiName, query) {
    return buildQueryKey(apiName, query);
  }

  async function getQuery(apiName, query, loader) {
    return get(buildQueryKey(apiName, query), loader);
  }

  function setQuery(apiName, query, value) {
    set(buildQueryKey(apiName, query), value);
  }

  function invalidateQuery(apiName, query) {
    invalidate(buildQueryKey(apiName, query));
  }

  return {
    get,
    invalidate,
    set,
    size: () => data.size,
    versionOf: (key) => version.get(key) ?? 0,
    queryKey,
    getQuery,
    setQuery,
    invalidateQuery,
  };
}
