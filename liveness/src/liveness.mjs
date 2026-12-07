
// 存活检查：浅检查与深检查、依赖降级、连续失败
export function shallow() {
  return { ok: true, check: "process" };
}

// 深检查：依赖不可用时不能直接判死，否则一个下游抖动会把整批实例摘掉
export function deep(deps, { critical = [] } = {}) {
  const down = Object.entries(deps).filter(([, v]) => !v).map(([k]) => k);
  const criticalDown = down.filter((d) => critical.includes(d));
  if (criticalDown.length) return { ok: false, reason: "critical_down", down: criticalDown };
  return { ok: true, degraded: down.length > 0, down };
}

// 连续失败：单次失败不算，连续多次才摘，避免抖动误判
export function createCounter({ threshold = 3 } = {}) {
  const n = new Map();
  return {
    record(key, ok) {
      const cur = ok ? 0 : (n.get(key) ?? 0) + 1;
      n.set(key, cur);
      return { down: cur >= threshold, failures: cur };
    },
    get(key) { return n.get(key) ?? 0; },
    reset(key) { n.delete(key); },
  };
}

// 分离：存活和就绪是两个问题，启动中应该就绪失败但存活成功
export function readiness(ready) {
  return ready ? { status: 200, body: "ready" } : { status: 503, body: "starting" };
}
