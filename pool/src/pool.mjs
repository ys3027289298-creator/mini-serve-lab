
// 连接池：借还、上限、空闲回收、等待队列
export function createPool({ max = 3, idleMs = 1000, factory, now = () => Date.now() } = {}) {
  const free = [];
  const busy = new Set();
  const waiters = [];
  let made = 0;
  const mk = () => { made++; return factory(); };

  const hand = (conn) => {
    busy.add(conn);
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
      if (w) { busy.add(conn); w(conn); return { ok: true, handed: true }; }
      free.push({ conn, at: now() });
      return { ok: true, handed: false };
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
    get stats() { return { free: free.length, busy: busy.size, created: made, waiting: waiters.length }; },
    get size() { return busy.size + free.length; },
  };
}
