
// 会话：创建、续期、并发踢出、会话固定防护
//
// 身份不变量（本模块的核心约定）：
//   会话 id 只在登录 create() 时生成一次；touch() 读时续期只滑动 expireAt，
//   绝不换 id。id 在有效期内恒定，只有过期（touch/peek 判定）或主动登出
//   （destroy/destroyAll）才失效。任何「每次请求轮换 id」的写法都会让两台
//   设备拿着互相作废的 id 冲突，表现为互相踢下线。
export function createSessions({ ttlMs = 1000, maxPerUser = 2, now = () => Date.now() } = {}) {
  const store = new Map();
  let seq = 0;
  return {
    create(userId, meta = {}) {
      // 会话固定攻击：登录时必须换新 id，不能沿用旧的；
      // 之后整个会话生命周期内这个 id 不再变化。
      const id = `s${++seq}-${now()}`;
      const mine = [...store.values()].filter((s) => s.userId === userId && s.expireAt > now());
      if (mine.length >= maxPerUser) {
        const oldest = mine.sort((a, b) => a.expireAt - b.expireAt)[0];
        store.delete(oldest.id);
      }
      const ts = now();
      store.set(id, {
        id,
        userId,
        expireAt: ts + ttlMs,
        at: ts,
        lastSeenAt: ts,
        ...meta,
      });
      return id;
    },
    // 读时续期，滑动过期；返回的 sessionId 与入参相同（不换 id）
    touch(id) {
      const s = store.get(id);
      if (!s) return null;
      if (s.expireAt <= now()) { store.delete(id); return null; }
      s.expireAt = now() + ttlMs;
      s.lastSeenAt = now();
      return { userId: s.userId, sessionId: s.id, deviceFingerprint: s.deviceFingerprint ?? null };
    },
    // 只读快照，不续期：供多机房路由做「主库真值」裁决，避免读路径产生写副作用
    peek(id) {
      const s = store.get(id);
      if (!s) return null;
      if (s.expireAt <= now()) return null;
      return s;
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
