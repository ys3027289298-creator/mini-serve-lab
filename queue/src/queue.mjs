
// 任务队列：优先级、可见性超时、重试上限、死信
export function createQueue({ visibilityMs = 1000, maxAttempt = 3, now = () => Date.now() } = {}) {
  const ready = [];
  const inflight = new Map();
  const dead = [];
  const done = [];
  let seq = 0;
  return {
    push(payload, { priority = 0 } = {}) {
      const id = ++seq;
      ready.push({ id, payload, priority, attempt: 0, visibleAt: 0 });
      ready.sort((a, b) => b.priority - a.priority || a.id - b.id);
      return id;
    },
    // 取一条可见的；取走后设置可见性超时，超时未确认就重新可见
    async claim() {
      const t = now();
      for (const m of inflight) {
        if (t - m[1].claimedAt >= visibilityMs) {
          m[1].attempt++;
          if (m[1].attempt >= maxAttempt) { dead.push(m[1].payload); inflight.delete(m[0]); }
          else { ready.push(m[1]); inflight.delete(m[0]); }
        }
      }
      if (!ready.length) return null;
      const msg = ready.shift();
      inflight.set(msg.id, { ...msg, claimedAt: t });
      return { id: msg.id, payload: msg.payload, attempt: msg.attempt };
    },
    ack(id) {
      if (!inflight.has(id)) return false;
      done.push(inflight.get(id).payload);
      inflight.delete(id);
      return true;
    },
    get stats() {
      return { ready: ready.length, inflight: inflight.size, dead: dead.length, done: done.length };
    },
    deadLetters() { return [...dead]; },
  };
}
