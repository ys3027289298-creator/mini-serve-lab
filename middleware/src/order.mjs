
// 中间件顺序的偏序求解：约束写成 [before, after]，拓扑排序解出合法顺序
// 有环 => 依赖设计错误；解不唯一 => 约束不足，顺序存在歧义

// 校验一个给定顺序是否满足全部偏序约束
export function satisfies(order, constraints) {
  const pos = new Map(order.map((name, i) => [name, i]));
  return constraints.every(([a, b]) => {
    if (!pos.has(a) || !pos.has(b)) return false;
    return pos.get(a) < pos.get(b);
  });
}

function buildGraph(nodes, constraints) {
  const indeg = new Map(nodes.map((n) => [n, 0]));
  const adj = new Map(nodes.map((n) => [n, []]));
  for (const [a, b] of constraints) {
    if (!indeg.has(a) || !indeg.has(b)) {
      throw new Error(`约束引用了未知节点: ${a} -> ${b}`);
    }
    adj.get(a).push(b);
    indeg.set(b, indeg.get(b) + 1);
  }
  return { indeg, adj };
}

// Tarjan 强连通分量：只有节点数 >1（或存在自环）的 SCC 才是真正的环
function findCycles(nodes, adj) {
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  let counter = 0;
  const cycles = [];

  const strong = (v) => {
    idx.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v)) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), idx.get(w)));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      const selfLoop = adj.get(v).includes(v);
      if (comp.length > 1 || selfLoop) cycles.push(comp.sort());
    }
  };

  for (const n of nodes) if (!idx.has(n)) strong(n);
  return cycles;
}

// 拓扑排序，返回 { unique, order, cycle }
// cycle 为 null 表示无环；否则是真正成环的节点（不含环的下游）
export function topological(nodes, constraints) {
  const { indeg, adj } = buildGraph(nodes, constraints);

  const cycles = findCycles(nodes, adj);
  if (cycles.length) {
    return { unique: false, order: [], cycle: cycles.flat().sort() };
  }

  // Kahn 定序；每一步入度为 0 的节点超过 1 个 => 解不唯一
  const indeg2 = new Map(indeg);
  const order = [];
  let unique = true;
  const remaining = new Set(nodes);
  while (remaining.size) {
    const ready = [...remaining].filter((n) => indeg2.get(n) === 0).sort();
    if (ready.length > 1) unique = false;
    const pick = ready[0]; // 排序后取第一个，保证输出确定
    order.push(pick);
    remaining.delete(pick);
    for (const nxt of adj.get(pick)) indeg2.set(nxt, indeg2.get(nxt) - 1);
  }
  return { unique, order, cycle: null };
}

// 标准依赖偏序：
// 解析请求体 -> 鉴权 -> 业务；日志包住整条链（进入先于一切、离开后于一切）
export const NAMES = ['logger', 'bodyParser', 'auth', 'business'];

export const PRESET_CONSTRAINTS = [
  ['bodyParser', 'auth'],
  ['auth', 'business'],
  ['logger', 'bodyParser'],
  ['logger', 'auth'],
  ['logger', 'business'],
];

// 由偏序解出的唯一合法顺序（日志在最外层，向内依次解析、鉴权、业务）
export function resolveOrder() {
  const r = topological(NAMES, PRESET_CONSTRAINTS);
  if (r.cycle) throw new Error(`依赖存在环: ${r.cycle.join(' -> ')}`);
  return r.order;
}
