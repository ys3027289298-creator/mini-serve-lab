
// 积压治理：端到端吞吐测算 + 确定性排队模拟
// 三个数：实例数、单实例速率、优先级划分
// 解析式与模拟互相校验（误差 < 20%）；无随机、无墙钟，同一批任务重放两次完成时刻相同

// 端到端吞吐 = min(实例数 × 单实例速率, 下游限流)
// 只有两者匹配时加实例才有意义
export function effectiveThroughput({ instances, ratePerInstance, downstreamLimit }) {
  return Math.min(instances * ratePerInstance, downstreamLimit);
}

// 实例数 = 下游限流 / 单实例速率，向上取整；多配一台都是浪费
export function instancesNeeded({ downstreamLimit, ratePerInstance }) {
  return Math.ceil(downstreamLimit / ratePerInstance);
}

// 三个数一次给齐：实例数、单实例速率、优先级划分（实时/批量各自独占的消费者数）
// realtimeRate 为实时任务到达速率（条/秒），headroom 为实时通道预留的冗余倍数
export function planCapacity({ ratePerInstance, downstreamLimit, realtimeRate = 0, headroom = 2 }) {
  const instances = instancesNeeded({ downstreamLimit, ratePerInstance });
  const realtime = realtimeRate > 0 ? Math.max(1, Math.ceil((realtimeRate * headroom) / ratePerInstance)) : 0;
  return {
    instances,
    ratePerInstance,
    throughput: effectiveThroughput({ instances, ratePerInstance, downstreamLimit }),
    split: { realtime, batch: Math.max(1, instances - realtime) },
  };
}

// 小顶堆：优先级高者先出，同优先级按入队序号（确定性 tie-break）
function makeHeap() {
  const a = [];
  const less = (x, y) => x.priority > y.priority || (x.priority === y.priority && x.id < y.id);
  return {
    get size() { return a.length; },
    push(m) {
      a.push(m);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(a[i], a[p])) break;
        [a[i], a[p]] = [a[p], a[i]];
        i = p;
      }
    },
    pop() {
      const top = a[0];
      const last = a.pop();
      if (a.length) {
        a[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let s = i;
          if (l < a.length && less(a[l], a[s])) s = l;
          if (r < a.length && less(a[r], a[s])) s = r;
          if (s === i) break;
          [a[i], a[s]] = [a[s], a[i]];
          i = s;
        }
      }
      return top;
    },
  };
}

// 确定性离散事件模拟
// tasks: [{ arriveAt?, priority?, class? }]（下标即入队序号）
// consumers: [{ rate, classes? }]；classes 缺省表示处理全部类别
//   任务归入消费者配置中第一个接受其类别的组，同组共享一个就绪堆
// downstreamLimit: 下游每秒可接调用数；每条任务完成需一个下游令牌，令牌按固定间隔发放
// ttlMs: 等待超过该时长的任务直接丢弃（计入 dropped）
// 返回 { finishedAt, completed, dropped, classes: { [class]: { count, avgWait, maxWait } } }
export function simulate({ tasks, consumers, downstreamLimit = Infinity, ttlMs = Infinity }) {
  if (!consumers.length) throw new Error('至少需要一个消费者');
  const arrivals = tasks
    .map((t, id) => ({ id, arriveAt: t.arriveAt ?? 0, priority: t.priority ?? 0, cls: t.class ?? 'default' }))
    .sort((x, y) => x.arriveAt - y.arriveAt || x.id - y.id);

  const groups = [];
  const pool = [];
  for (const c of consumers) {
    const classes = c.classes ?? null;
    let g = groups.find((g) => g.classes === classes || (g.classes && classes && g.classes.join() === classes.join()));
    if (!g) {
      g = { classes, arrivals: [], ai: 0, heap: makeHeap() };
      groups.push(g);
    }
    const consumer = { rate: c.rate, freeAt: 0, group: g };
    pool.push(consumer);
  }
  for (const m of arrivals) {
    const g = groups.find((g) => g.classes === null || g.classes.includes(m.cls));
    if (!g) throw new Error(`没有消费者能处理类别 ${m.cls}`);
    g.arrivals.push(m);
  }

  const slotMs = 1000 / downstreamLimit; // 下游令牌间隔；不限流时为 0
  let nextSlot = 0;
  const total = arrivals.length;
  let completed = 0;
  let dropped = 0;
  let finishedAt = 0;
  const classes = {};

  while (completed + dropped < total) {
    // 取最早空闲的消费者（配置顺序 tie-break，保证确定性）
    let c = null;
    for (const p of pool) if (p.freeAt < (c?.freeAt ?? Infinity)) c = p;
    if (!c || c.freeAt === Infinity) break;
    const t = c.freeAt;
    const g = c.group;
    while (g.ai < g.arrivals.length && g.arrivals[g.ai].arriveAt <= t) g.heap.push(g.arrivals[g.ai++]);
    // 堆顶惰性丢弃过期任务
    let m = null;
    while (g.heap.size) {
      const top = g.heap.pop();
      if (t - top.arriveAt > ttlMs) { dropped++; continue; }
      m = top;
      break;
    }
    if (!m) { // 当前无可见任务：空闲到本组下一个任务到达
      c.freeAt = g.ai < g.arrivals.length ? g.arrivals[g.ai].arriveAt : Infinity;
      continue;
    }
    const svc = 1000 / c.rate;
    const slot = Math.max(t + svc, nextSlot); // 处理完还要等下游令牌，消费者一直占用到完成
    nextSlot = slot + slotMs;
    c.freeAt = slot;
    if (slot > finishedAt) finishedAt = slot;
    completed++;
    const wait = t - m.arriveAt;
    const s = classes[m.cls] ?? (classes[m.cls] = { count: 0, totalWait: 0, maxWait: 0 });
    s.count++;
    s.totalWait += wait;
    if (wait > s.maxWait) s.maxWait = wait;
  }

  const byClass = {};
  for (const [k, s] of Object.entries(classes)) {
    byClass[k] = { count: s.count, avgWait: s.totalWait / s.count, maxWait: s.maxWait };
  }
  return { finishedAt, completed, dropped, classes: byClass };
}

// 两种积压处理对照：扩容消化（成本高但不丢数据）vs 过期丢弃（便宜但会丢）
// 各算一次消化耗时与数据丢失量，按这两项排序取舍
export function compareStrategies({ backlog, ratePerInstance, downstreamLimit, ttlMs }) {
  const tasks = Array.from({ length: backlog }, () => ({ arriveAt: 0 }));
  const instances = instancesNeeded({ downstreamLimit, ratePerInstance });
  const scaleUp = simulate({
    tasks,
    consumers: Array.from({ length: instances }, () => ({ rate: ratePerInstance })),
    downstreamLimit,
  });
  const dropExpired = simulate({
    tasks,
    consumers: [{ rate: ratePerInstance }],
    downstreamLimit,
    ttlMs,
  });
  return {
    scaleUp: { instances, finishedAt: scaleUp.finishedAt, dropped: scaleUp.dropped },
    dropExpired: { instances: 1, finishedAt: dropExpired.finishedAt, dropped: dropExpired.dropped },
  };
}
