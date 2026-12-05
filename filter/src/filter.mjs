
// 过滤器链：显式顺序、彻底短路、明确异常语义
//
// 三个结论：
// 1. 顺序的声明方式：每个过滤器声明 reads/writes（它读写了请求的哪些部分），
//    依赖由读写关系推导（写者先于读者），注册时按依赖拓扑排序；
//    与文件加载顺序无关，同一份声明在任何环境下排出同一条链。
// 2. 短路的终止点：任一过滤器拒绝即终止主链，拒绝原因交给错误处理；
//    若已执行的过滤器声明了 cleanup，终止点延后到清理阶段结束（逆序清理）。
// 3. 异常的语义：默认 fail-closed——异常让整条链失败并进入错误处理，
//    不会被兜底吞成成功响应；只有显式声明 onError:'continue' 的
//    非安全过滤器才允许跳过错继续。critical 过滤器强制 fail。

// 从读写声明推导依赖：写者先于读者；写-写冲突按名字定序并记录
export function deriveDeps(decls) {
  const edges = new Map(decls.map((d) => [d.name, new Set()]));
  const conflicts = [];
  const overlap = (a = [], b = []) => a.filter((x) => b.includes(x));
  for (let i = 0; i < decls.length; i++) {
    for (let j = i + 1; j < decls.length; j++) {
      const a = decls[i], b = decls[j];
      for (const r of overlap(a.writes, b.reads)) edges.get(b.name).add(a.name);
      for (const r of overlap(b.writes, a.reads)) edges.get(a.name).add(b.name);
      const ww = overlap(a.writes, b.writes);
      if (ww.length) {
        const [first, second] = a.name <= b.name ? [a, b] : [b, a];
        edges.get(second.name).add(first.name);
        conflicts.push({ resources: ww, between: [a.name, b.name], resolved: `${first.name} -> ${second.name}` });
      }
    }
  }
  return { edges, conflicts };
}

// 确定性拓扑排序（Kahn）：就绪集合同级按 (名字, 注册序号) 取最小，
// 同样的声明永远排出同样的链；有环直接报错
export function topoSort(decls, edges) {
  const graph = edges ?? deriveDeps(decls).edges;
  const index = new Map(decls.map((d, i) => [d.name, i]));
  const indeg = new Map(decls.map((d) => [d.name, 0]));
  const succ = new Map(decls.map((d) => [d.name, []]));
  for (const [name, preds] of graph) {
    if (!indeg.has(name)) continue;
    for (const p of preds) {
      if (!indeg.has(p)) continue;
      indeg.set(name, indeg.get(name) + 1);
      succ.get(p).push(name);
    }
  }
  const cmp = (x, y) =>
    x.name < y.name ? -1 : x.name > y.name ? 1 : index.get(x.name) - index.get(y.name);
  const ready = decls.filter((d) => indeg.get(d.name) === 0).sort(cmp);
  const order = [];
  while (ready.length) {
    const d = ready.shift();
    order.push(d);
    for (const n of succ.get(d.name)) {
      indeg.set(n, indeg.get(n) - 1);
      if (indeg.get(n) === 0) {
        ready.push(decls[index.get(n)]);
        ready.sort(cmp);
      }
    }
  }
  if (order.length !== decls.length) {
    const rest = decls.filter((d) => !order.includes(d)).map((d) => d.name);
    throw new Error(`依赖存在环: ${rest.join(', ')}`);
  }
  return order;
}

export function createChain(opts = {}) {
  const entries = [];
  const use = (fn, meta = {}) => {
    const name = meta.name || fn.name || `f${entries.length}`;
    if (entries.some((e) => e.name === name)) throw new Error(`重复的过滤器: ${name}`);
    entries.push({
      fn,
      name,
      reads: meta.reads || [],
      writes: meta.writes || [],
      // critical（影响安全）强制 fail；其余默认 fail，显式声明才允许 continue
      onError: meta.critical ? 'fail' : meta.onError || 'fail',
      cleanup: meta.cleanup || null,
    });
    return api;
  };
  // 执行计划：拓扑序 + 推导出的依赖与冲突，可审查、可重放
  const plan = () => {
    const { edges, conflicts } = deriveDeps(entries);
    return { order: topoSort(entries, edges), edges, conflicts };
  };
  const run = async (ctx) => {
    const { order } = plan();
    const trace = [];
    const executed = [];
    // 终止点：主链停下后，若已执行的过滤器声明了清理，逆序走完清理阶段，
    // 再把结果（含拒绝原因）交给错误处理
    const finish = async (outcome) => {
      for (const e of [...executed].reverse()) {
        if (!e.cleanup) continue;
        try {
          await e.cleanup(ctx, outcome);
          trace.push({ name: e.name, result: 'cleanup' });
        } catch (ce) {
          trace.push({ name: e.name, result: 'cleanup-error', error: ce.message });
        }
      }
      if (opts.onError) await opts.onError(outcome, ctx);
      return { ...outcome, ctx, trace };
    };
    for (const e of order) {
      executed.push(e);
      try {
        const r = await e.fn(ctx);
        const rejected = r === false || (r && (r.reject !== undefined || r.ok === false));
        if (rejected) {
          const reason = (r && (r.reject || r.reason)) || `${e.name} rejected`;
          trace.push({ name: e.name, result: 'stop', reason });
          return finish({ ok: false, kind: 'reject', stopped: e.name, reason });
        }
        trace.push({ name: e.name, result: 'pass' });
      } catch (err) {
        if (e.onError === 'continue') {
          trace.push({ name: e.name, result: 'error', error: err.message, continued: true });
          continue;
        }
        trace.push({ name: e.name, result: 'error', error: err.message });
        return finish({ ok: false, kind: 'error', filter: e.name, error: err.message });
      }
    }
    return { ok: true, ctx, trace };
  };
  const api = {
    use,
    run,
    plan,
    get length() { return entries.length; },
  };
  return api;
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
