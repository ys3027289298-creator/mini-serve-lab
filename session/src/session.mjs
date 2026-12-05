
// 会话：创建、续期、并发踢出、会话固定防护
export function createSessions({ ttlMs = 1000, maxPerUser = 2, now = () => Date.now() } = {}) {
  const store = new Map();
  let seq = 0;
  return {
    create(userId) {
      // 会话固定攻击：登录时必须换新 id，不能沿用旧的
      const id = `s${++seq}-${now()}`;
      const mine = [...store.values()].filter((s) => s.userId === userId && s.expireAt > now());
      if (mine.length >= maxPerUser) {
        const oldest = mine.sort((a, b) => a.expireAt - b.expireAt)[0];
        store.delete(oldest.id);
      }
      store.set(id, { id, userId, expireAt: now() + ttlMs, at: now() });
      return id;
    },
    // 读时续期，滑动过期
    touch(id) {
      const s = store.get(id);
      if (!s) return null;
      if (s.expireAt <= now()) { store.delete(id); return null; }
      s.expireAt = now() + ttlMs;
      return { userId: s.userId };
    },
    destroy(id) { return store.delete(id); },
    // 踢出用户所有会话，用于改密码后
    destroyAll(userId) {
      let n = 0;
      for (const [id, s] of store) if (s.userId === userId) { store.delete(id); n++; }
      return n;
    },
    count(userId) { return [...store.values()].filter((s) => s.userId === userId && s.expireAt > now()).length; },
  };
}
