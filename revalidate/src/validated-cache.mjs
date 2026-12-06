// 服务端缓存重验证（详情页缓存事故修复）：
//
// 事故链：下架只改了数据库状态，详情页读的是 TTL=6 小时的缓存，
// 下架没有通知缓存，于是 6 小时内详情照常展示、加购照常成功。
//
// 修复不变量（题面式子）：
//
//   每次命中缓存之前，都要先确认一次校验器（validator）是否还有效。
//
// 校验器自身可以按刷新间隔 T_refresh 回源刷新快照，此时失效的传播延迟上界为
//
//   D_propagate <= T_refresh
//
// 而 T_refresh 由业务可接受的陈旧窗口 W 定出：T_refresh = W
// （取等号时最坏传播延迟恰好等于可接受窗口）。
//
// 两种运行模式：
//   * validatorIntervalMs = 0（默认）：每次命中都实时调用 fetch 校验器，
//     下架在下一次读取即生效，最准；代价是每次缓存命中多一次校验查询
//     （取舍：重验证则准，但每次都要查）。
//   * validatorIntervalMs > 0：校验器快照按间隔复用，命中时做本地确认，
//     校验器到期才回源；用可接受陈旧窗口换校验查询次数。
//
// 纯 HTTP 条件校验（ETag / If-Modified-Since / 304）仍在 ./revalidate.mjs。

// 由可接受陈旧窗口 W 定校验器刷新间隔：间隔不得超过窗口。
export function refreshIntervalForWindow(staleWindowMs) {
  if (typeof staleWindowMs !== 'number' || !Number.isFinite(staleWindowMs) || staleWindowMs <= 0) {
    throw new Error('可接受陈旧窗口必须是正数毫秒');
  }
  return Math.floor(staleWindowMs);
}

// 失效传播延迟上界：就是校验器的刷新间隔。
export function propagationDelayBound(refreshIntervalMs) {
  if (typeof refreshIntervalMs !== 'number' || !Number.isFinite(refreshIntervalMs) || refreshIntervalMs < 0) {
    throw new Error('校验器刷新间隔必须是非负毫秒');
  }
  return refreshIntervalMs;
}

// 校验器快照在当前时钟下是否仍可直接用于"命中前确认"。
// intervalMs = 0 表示从不复用快照，每次都回源。
export function validatorSnapshotFresh({ fetchedAt, now, intervalMs }) {
  if (intervalMs === 0) return false;
  if (typeof fetchedAt !== 'number') return false;
  return now - fetchedAt < intervalMs;
}

// 校验器快照：key -> { result, fetchedAt }，带刷新去重前的计数。
export function createValidatorRefresher({ fetch, intervalMs = 0, now = () => Date.now() } = {}) {
  if (typeof fetch !== 'function') throw new Error('校验器必须提供 fetch(key)');
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new Error('校验器刷新间隔必须是非负毫秒');
  }
  const snapshots = new Map();
  const stats = { confirmations: 0, sourceFetches: 0, localReuses: 0, forcedRefreshes: 0 };

  async function check(key, { force = false } = {}) {
    // 每一次缓存命中都会走到这里做一次"确认"
    stats.confirmations += 1;
    const snap = snapshots.get(key);
    if (!force && snap && validatorSnapshotFresh({ fetchedAt: snap.fetchedAt, now: now(), intervalMs })) {
      stats.localReuses += 1;
      return snap.result;
    }
    if (force) stats.forcedRefreshes += 1;
    stats.sourceFetches += 1;
    const result = await fetch(key);
    const stamped = result == null ? null : { ...result };
    snapshots.set(key, { result: stamped, fetchedAt: now() });
    return stamped;
  }

  function forget(key) {
    snapshots.delete(key);
  }

  function snapshotAt(key) {
    return snapshots.get(key)?.fetchedAt ?? null;
  }

  return {
    check,
    forget,
    snapshotAt,
    stats: () => ({ ...stats }),
  };
}

// 比对缓存条目携带的校验器结果与本次确认结果，决定缓存值能否继续服务。
//   invalid —— 校验器明确判定失效（如商品 status=off_shelf），必须换源
//   changed —— 校验器版本号变化（状态版本/更新时间前进），旧值不能继续用
//   unknown —— 本次没有拿到校验器结果，fail toward source，重新读源
//   ok      —— 校验器仍有效且版本一致
export function decideValidator(stored, current) {
  if (current == null) return 'unknown';
  if (current.valid === false) return 'invalid';
  if (stored?.version != null && current.version != null && stored.version !== current.version) {
    return 'changed';
  }
  return 'ok';
}

// 带重验证的缓存。返回值语义与 createCache 一样是"值"，
// 但每次命中都会先过校验器；观测通过 stats() 与 onEvent 回调获得。
export function createValidatedCache(options = {}) {
  const {
    ttlMs = 6 * 60 * 60 * 1000, // 详情值缓存 TTL：事故中的 6 小时；重验证后它只是外层硬兜底
    now = () => Date.now(),
    onEvent = null,
    validator = null,
    fetchValidator = null,
    validatorIntervalMs = 0,
  } = options;

  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('缓存 TTL 必须是正数毫秒');
  }

  const v = validator ?? createValidatorRefresher({ fetch: fetchValidator, intervalMs: validatorIntervalMs, now });

  // key -> { value, at, validator }
  const store = new Map();
  const inflight = new Map();
  const stats = {
    hits: 0,
    misses: 0,
    servedAfterRevalidation: 0,
    invalidDetected: 0,
    changedDetected: 0,
    unknownValidator: 0,
    ttlReloads: 0,
    loads: 0,
    explicitInvalidations: 0,
  };

  function emit(type, detail = {}) {
    if (typeof onEvent === 'function') onEvent({ type, at: now(), ...detail });
  }

  // 回源加载详情；同一 key 的并发加载合并为一次（与 createCache 同样的穿透保护）。
  // validatorResult 可由命中路径直接带入（刚确认过的结果），避免失效时重复查校验器。
  function loadFresh(key, loader, validatorResult) {
    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
      const value = await loader(key);
      let vr = validatorResult;
      if (vr === undefined) {
        try {
          vr = await v.check(key);
        } catch (err) {
          vr = null;
          emit('validator-error', { key, error: err?.message ?? String(err) });
        }
      }
      store.set(key, { value, at: now(), validator: vr ?? null });
      stats.loads += 1;
      emit('loaded', { key });
      return value;
    })();
    inflight.set(key, job);
    job.finally(() => inflight.delete(key));
    return job;
  }

  async function get(key, loader) {
    if (typeof loader !== 'function') throw new Error('get(key, loader) 需要 loader 函数');
    const entry = store.get(key);

    if (!entry) {
      stats.misses += 1;
      emit('miss', { key });
      return loadFresh(key, loader);
    }

    stats.hits += 1;

    // 关键不变量：每次命中缓存之前，先确认校验器是否还有效。
    let current;
    try {
      current = await v.check(key);
    } catch (err) {
      emit('validator-error', { key, error: err?.message ?? String(err) });
      // 校验器本身不可用：不赌缓存，直接回源读权威数据
      return loadFresh(key, loader);
    }

    const decision = decideValidator(entry.validator, current);

    if (decision === 'invalid') {
      stats.invalidDetected += 1;
      store.delete(key);
      emit('validator-invalid', { key, reason: current?.reason ?? null });
      // 用刚拿到的失效裁决作为条目校验器快照，回源拿到的是下架后的最新详情
      return loadFresh(key, loader, current);
    }

    if (decision === 'changed') {
      stats.changedDetected += 1;
      emit('validator-changed', { key, from: entry.validator?.version ?? null, to: current?.version ?? null });
      return loadFresh(key, loader, current);
    }

    if (decision === 'unknown') {
      stats.unknownValidator += 1;
      emit('validator-unknown', { key });
      return loadFresh(key, loader);
    }

    // 校验器确认有效；值 TTL 作为外层硬兜底仍保留
    if (now() - entry.at >= ttlMs) {
      stats.ttlReloads += 1;
      emit('ttl-expired', { key, ageMs: now() - entry.at });
      return loadFresh(key, loader);
    }

    stats.servedAfterRevalidation += 1;
    emit('revalidated-hit', { key });
    return entry.value;
  }

  // 主动失效路径（下架流程若接上缓存通知即可调用）；
  // 重验证不依赖这条路径——它是兜底下的第二道，不是唯一防线。
  function invalidate(key) {
    const existed = store.delete(key);
    if (existed) stats.explicitInvalidations += 1;
    v.forget?.(key);
    emit('invalidate', { key });
  }

  function entry(key) {
    const e = store.get(key);
    return e ? { value: e.value, at: e.at, validator: e.validator } : null;
  }

  function getStats() {
    return { ...stats, validator: typeof v.stats === 'function' ? v.stats() : null };
  }

  return {
    get,
    invalidate,
    entry,
    has: (key) => store.has(key),
    size: () => store.size,
    stats: getStats,
  };
}
