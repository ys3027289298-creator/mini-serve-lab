
// 过滤器链：顺序、短路、异常传播、异步
export function createChain() {
  const filters = [];
  return {
    use(fn) { filters.push(fn); return this; },
    // 按注册顺序执行，任一个返回 false 就短路
    async run(ctx) {
      const trace = [];
      for (let i = 0; i < filters.length; i++) {
        const name = filters[i].name || `f${i}`;
        try {
          const r = await filters[i](ctx);
          trace.push({ name, result: r === false ? 'stop' : 'pass' });
          if (r === false) return { ok: false, stopped: name, ctx, trace };
        } catch (e) {
          trace.push({ name, result: 'error', error: e.message });
          return { ok: false, error: e.message, ctx, trace };
        }
      }
      return { ok: true, ctx, trace };
    },
    get length() { return filters.length; },
  };
}

// 顺序校验：有依赖的过滤器必须排在依赖的后面
export function orderIssues(filters, deps) {
  const pos = new Map(filters.map((f, i) => [f, i]));
  const issues = [];
  for (const [f, need] of Object.entries(deps)) {
    if (!pos.has(f)) continue;
    for (const n of need) {
      if (pos.has(n) && pos.get(n) > pos.get(f)) issues.push({ filter: f, shouldFollow: n });
    }
  }
  return issues;
}

// 幂等：同一个过滤器不应被注册两次
export function dedupe(filters) {
  const seen = new Set();
  const out = [];
  const dup = [];
  for (const f of filters) {
    const k = f.name || String(f);
    if (seen.has(k)) dup.push(k); else { seen.add(k); out.push(f); }
  }
  return { out, dup };
}
