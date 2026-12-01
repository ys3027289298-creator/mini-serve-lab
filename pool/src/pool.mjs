
// 连接池：借还、上限、空闲回收、等待队列、租期强制回收
// 租期从 acquire 起算、覆盖整个事务（事务级而非语句级）；
// 超期由 reap() 强制回收：连接状态未知直接丢弃，计一次告警。
// 所有时间判断只依赖注入的 now，同样的事件序列重放结果一致。
export function createPool({ max = 3, idleMs = 1000, leaseMs = null, factory, now = () => Date.now(), onReclaim = () => {} } = {}) {
  const free = [];
  const busy = new Map(); // conn -> 借出时刻
  const waiters = [];
  let made = 0;
  let reclaimed = 0;
  const mk = () => { made++; return factory(); };

  const hand = (conn) => {
    busy.set(conn, now());
    return conn;
  };

  return {
    async acquire() {
      // 先复用空闲
      while (free.length) {
        const e = free.pop();
        if (now() - e.at <= idleMs) return hand(e.conn);
        // 超时的不复用
      }
      if (busy.size + free.length < max) return hand(mk());
      // 满了，排队等
      return new Promise((resolve) => waiters.push(resolve));
    },
    release(conn) {
      if (!busy.delete(conn)) return { ok: false, reason: 'not_busy' };
      const w = waiters.shift();
      if (w) { busy.set(conn, now()); w(conn); return { ok: true, handed: true }; }
      free.push({ conn, at: now() });
      return { ok: true, handed: false };
    },
    // 强制回收超出租期的占用：连接不再可信，丢弃而不是回池
    reap() {
      if (leaseMs == null) return 0;
      const t = now();
      let n = 0;
      for (const [conn, since] of [...busy]) {
        if (t - since > leaseMs) {
          busy.delete(conn);
          reclaimed++;
          n++;
          onReclaim(conn);
          // 腾出名额后若有人排队，新建连接补上
          const w = waiters.shift();
          if (w) { const c = mk(); busy.set(c, t); w(c); }
        }
      }
      return n;
    },
    // 定时回收空闲
    sweep() {
      const t = now();
      let n = 0;
      for (let i = free.length - 1; i >= 0; i--) {
        if (t - free[i].at > idleMs) { free.splice(i, 1); n++; }
      }
      return n;
    },
    get stats() { return { free: free.length, busy: busy.size, created: made, waiting: waiters.length, reclaimed }; },
    get size() { return busy.size + free.length; },
  };
}
