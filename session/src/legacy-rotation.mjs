
// 反面对照：题目复盘里那个「会话 id 每次请求都更新」的旧实现的忠实重建。
//
// 故障机制（按题述）：每个用户只有一个「当前 id」槽位；每次请求都新造 id、
// 并作废旧的当前 id。两台设备交替请求时，A 的轮换会把槽位上 B 持有的 id 作废，
// B 下一拍拿着自己的 id 来就被判冲突——于是两台设备互相顶掉，换个页面掉一次。
//
// 这个模块只用于测试/基准对照，证明稳定 id 设计把这类冲突降到 0；
// 生产路径不要 import 它。

export function createBuggyRotationService({ now = () => Date.now(), ttlMs = 60_000 } = {}) {
  const records = new Map(); // id -> { userId, expireAt }
  const slot = new Map();   // userId -> 当前 id（跨设备共享的单个槽位，bug 根源）
  let seq = 0;
  const mint = (userId) => `rot${++seq}-${now()}-${userId}`;

  function alive(rec) { return rec && rec.expireAt > now(); }

  return {
    kind: 'buggy-per-request-rotation',
    login(userId) {
      const id = mint(userId);
      records.set(id, { userId, expireAt: now() + ttlMs });
      slot.set(userId, id); // 登录也覆盖用户槽位
      return { sessionId: id, userId, authenticated: true, rotated: false };
    },
    // 每次请求都轮换 id：新 id 落槽，旧当前 id 被作废。
    request(sessionId) {
      const rec = records.get(sessionId);
      if (!alive(rec)) {
        return { authenticated: false, reason: 'conflict', sessionId };
      }
      const userId = rec.userId;
      const oldCurrent = slot.get(userId);
      const newId = mint(userId);
      // 作废旧的「当前 id」——它可能正被另一台设备持有
      if (oldCurrent && oldCurrent !== newId) records.delete(oldCurrent);
      records.delete(sessionId);
      records.set(newId, { userId, expireAt: now() + ttlMs });
      slot.set(userId, newId);
      // 注意：返回的是新 id；客户端若每次都更新 cookie，单设备自身能跟上，
      // 但另一台设备手里的 id 已被上面的 delete(oldCurrent) 作废。
      return { authenticated: true, userId, sessionId: newId, rotated: true };
    },
    logout(sessionId) {
      const rec = records.get(sessionId);
      if (rec) slot.delete(rec.userId);
      return records.delete(sessionId);
    },
    logoutAll(userId) {
      let n = 0;
      for (const [id, rec] of records) if (rec.userId === userId) { records.delete(id); n++; }
      slot.delete(userId);
      return n;
    },
    count(userId) {
      let n = 0;
      for (const rec of records.values()) if (rec.userId === userId && alive(rec)) n++;
      return n;
    },
    _records: records,
    _slot: slot,
  };
}
