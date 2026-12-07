
// 隔离区：隔离判定、有效期、解除、统计
export function create({ maxEntries = 1000 } = {}) {
  const items = new Map();
  return {
    put(key, reason, ttlMs) {
      if (items.size >= maxEntries && !items.has(key)) {
        // 满了之后淘汰最早进来的一条，不能拒绝新的
        const oldest = [...items.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) items.delete(oldest[0]);
      }
      items.set(key, { reason, at: Date.now(), ttlMs });
      return { ok: true, size: items.size };
    },
    has(key, now = Date.now()) {
      const it = items.get(key);
      if (!it) return { quarantined: false };
      if (now - it.at > it.ttlMs) {
        items.delete(key);
        return { quarantined: false, expired: true };
      }
      return { quarantined: true, reason: it.reason, leftMs: it.ttlMs - (now - it.at) };
    },
    release(key) { return { ok: items.delete(key) }; },
    get size() { return items.size; },
  };
}

// 判定：连续失败几次才隔离，一次失败就隔离会误伤网络抖动
export function shouldQuarantine(failures, { threshold = 3 } = {}) {
  return { quarantine: failures >= threshold, failures, threshold };
}

// 有效期：隔离时长随失败次数递增，但不能无限长
export function ttl(failures, { baseMs = 10000, maxMs = 300000 } = {}) {
  return Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, failures - 3)));
}
