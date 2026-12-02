
// 优雅停机：信号处理、排空、超时兜底、拒绝新请求
export function createShutdown({ drainMs = 1000, now = () => Date.now() } = {}) {
  let phase = 'running';
  let startedAt = 0;
  let inflight = 0;
  const hooks = [];
  return {
    get phase() { return phase; },
    // 排空阶段照收请求但不再接新连接；关闭阶段一律拒绝
    accept() {
      if (phase === 'running') { inflight++; return { ok: true }; }
      if (phase === 'draining') return { ok: false, reason: 'draining' };
      return { ok: false, reason: 'shutting_down' };
    },
    done() { if (inflight > 0) inflight--; return inflight; },
    begin() {
      if (phase !== 'running') return { ok: false, reason: 'already' };
      phase = 'draining';
      startedAt = now();
      return { ok: true };
    },
    // 排空要么等请求归零、要么超时强制关
    tick() {
      if (phase === 'draining') {
        if (inflight === 0) { phase = 'closed'; return { phase, clean: true }; }
        if (now() - startedAt >= drainMs) { phase = 'closed'; return { phase, clean: false, abandoned: inflight }; }
      }
      return { phase };
    },
    onClose(fn) { hooks.push(fn); return hooks.length; },
    // 关闭钩子按注册逆序跑，像栈一样
    async close() {
      const order = [];
      for (const fn of [...hooks].reverse()) { await fn(); order.push(fn.name || 'hook'); }
      phase = 'closed';
      return order;
    },
    get inflight() { return inflight; },
  };
}
