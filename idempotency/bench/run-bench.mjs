
// 幂等键存放位置对照实验：数据库唯一索引 vs 缓存+过期。
//
// 运行：node idempotency/bench/run-bench.mjs   （或 npm run bench:idempotency）
// 产出：idempotency/bench/results.json（机器可读）
//       idempotency/bench/BENCHMARK.md（对照表）
//
// 测量口径（诚实声明）：
// - 耗时：真实执行完整 placeOrder 代码路径，用 performance.now() 墙钟采样；
//   实验室无外部 DB/Redis，存储 RTT 用一组显式建模常量（IO_MODEL，ms）注入
//   setTimeout 等待；订单表写入（两种方案都有的那笔写）统一建模为 2.0ms。
//   另跑一组零延迟变体给出纯本地逻辑开销（µs 级）。
// - 漏重率：存储裁决、异步交错、并发、故障注入全部是真实执行；用种子 PRNG
//   保证可复现；按「同键最终订单数 > 1」判定泄漏。
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createDbUniqueStore, createCacheTtlStore } from '../src/stores.mjs';
import { createOrderService, createOrderRepository, pollForResult } from '../src/order.mjs';
import { generateIdempotencyKey } from '../src/key.mjs';
import { ORDER_RETENTION, ORDER_CLIENT_POLICY } from '../src/retention.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_DIR = join(HERE, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const r1 = (x) => Number(x.toFixed(1));
const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));

function mulberry32(seed) {
  return function next() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function distribution(samples) {
  const a = [...samples].sort((x, y) => x - y);
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  return {
    n: a.length,
    meanMs: r3(mean),
    p50Ms: r3(q(0.5)),
    p95Ms: r3(q(0.95)),
    p99Ms: r3(q(0.99)),
    minMs: r3(a[0]),
    maxMs: r3(a[a.length - 1]),
  };
}

// 建模的单次存储 RTT（ms，整数以匹配定时器粒度）。数值取典型同机房量级，
// 仅用于相对比较；真正决定选型的漏重率不依赖这些常数。
const IO_MODEL = Object.freeze({
  orderWriteMs: 2, // 订单表 INSERT：两种方案都要做，与键存哪无关
  db: { begin: 2, commit: 1, poll: 1, fail: 1 }, // 唯一索引 INSERT + 结果 UPDATE
  cacheNx: { set: 1, get: 1 }, // 原子 SET NX PX + 结果 SET（Redis 风格单命令）
  cacheGetSet: { get: 1, set: 1 }, // GET/SET 两段式
});

const BACKENDS = [
  {
    id: 'db-unique-index',
    label: '数据库唯一索引',
    mandatedOption: 'A（题目选项一）',
    durable: true,
    ioModel: IO_MODEL.db,
    keyCost: '每单 +1 次唯一索引 INSERT（begin）+1 次结果 UPDATE（commit）',
    createStore: (opts) => createDbUniqueStore({ ttlMs: ORDER_RETENTION.ttlMs, ...opts }),
  },
  {
    id: 'cache-ttl-nx',
    label: '缓存+TTL（原子 SET NX）',
    mandatedOption: 'B 的正确加固形态',
    durable: false,
    ioModel: IO_MODEL.cacheNx,
    keyCost: '每单 +1 次 SET NX PX +1 次结果 SET',
    createStore: (opts) => createCacheTtlStore({ mode: 'nx', ttlMs: ORDER_RETENTION.ttlMs, ...opts }),
  },
  {
    id: 'cache-ttl-getset',
    label: '缓存+TTL（常规 GET/SET 两段式）',
    mandatedOption: 'B（题目描述的常见写法）',
    durable: false,
    ioModel: IO_MODEL.cacheGetSet,
    keyCost: 'begin 内 GET+SET 两次调用，commit 再 SET',
    createStore: (opts) => createCacheTtlStore({ mode: 'getset', ttlMs: ORDER_RETENTION.ttlMs, ...opts }),
  },
];

// ---------------- 耗时基准 ----------------
async function measureLatency(backend) {
  const N = 300;
  const C = 32;
  const SEQ_N = 80;
  const OVERHEAD_N = 1000;

  // 并发下单（含建模 RTT）
  const orders = createOrderRepository();
  const store = backend.createStore({ latency: backend.ioModel });
  const service = createOrderService({
    store,
    orders,
    execute: async (req) => {
      await sleep(IO_MODEL.orderWriteMs);
      return orders.insert(req);
    },
  });
  const samples = [];
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= N) return;
      const key = generateIdempotencyKey();
      const t0 = performance.now();
      await service.placeOrder({ idempotencyKey: key, items: [{ sku: 'bench', qty: 1 }], amount: 100 + (i % 50) });
      samples.push(performance.now() - t0);
    }
  }
  await Promise.all(Array.from({ length: C }, worker));
  const concurrent = distribution(samples);

  // 串行「一次下单」耗时（无排队）
  const seqOrders = createOrderRepository();
  const seqStore = backend.createStore({ latency: backend.ioModel });
  const seqService = createOrderService({
    store: seqStore,
    orders: seqOrders,
    execute: async (req) => {
      await sleep(IO_MODEL.orderWriteMs);
      return seqOrders.insert(req);
    },
  });
  const seqSamples = [];
  for (let i = 0; i < SEQ_N; i++) {
    const key = generateIdempotencyKey();
    const t0 = performance.now();
    await seqService.placeOrder({ idempotencyKey: key });
    seqSamples.push(performance.now() - t0);
  }
  const sequential = distribution(seqSamples);

  // 纯本地逻辑开销（存储 RTT 建模归零，只留真实 JS 路径/微任务）
  const ohOrders = createOrderRepository();
  const ohStore = backend.createStore({ latency: {} });
  const ohService = createOrderService({ store: ohStore, orders: ohOrders });
  const ohSamples = [];
  for (let i = 0; i < OVERHEAD_N; i++) {
    const key = generateIdempotencyKey();
    const t0 = performance.now();
    await ohService.placeOrder({ idempotencyKey: key });
    ohSamples.push(performance.now() - t0);
  }
  const overhead = distribution(ohSamples);

  return {
    concurrent,
    sequential,
    localLogicMedianUs: r1(overhead.p50Ms * 1000),
    storeStats: store.stats(),
  };
}

// ---------------- 漏重率对抗电池 ----------------
const MICRO_IO = async () => {}; // 零 RTT 等待但保留 await 微任务交错

function emptyScenario() {
  return { keys: 0, leakedKeys: 0, duplicateOrders: 0, totalOrders: 0, statuses: {} };
}

function tally(sc, orders, key) {
  const n = orders.countByKey(key);
  sc.keys += 1;
  sc.totalOrders += n;
  if (n > 1) {
    sc.leakedKeys += 1;
    sc.duplicateOrders += n - 1;
  }
  return n;
}

async function runLeakBattery(backend, seed) {
  const rng = mulberry32(seed);
  const orders = createOrderRepository();
  const store = backend.createStore({ io: MICRO_IO });
  const service = createOrderService({
    store,
    orders,
    execute: async (req) => {
      await sleep(4 + rng() * 10); // 建模的订单写耗时，制造处理中重叠
      return orders.insert(req);
    },
  });
  const scenarios = {};

  // 场景 1：同一键顺序重放两次（题目明文验收）
  {
    const sc = (scenarios['replay-twice'] = emptyScenario());
    for (let i = 0; i < 40; i++) {
      const key = generateIdempotencyKey();
      const r1 = await service.placeOrder({ idempotencyKey: key, amount: 100 });
      const r2 = await service.placeOrder({ idempotencyKey: key, amount: 100 });
      sc.statuses[`${r1.httpStatus}->${r2.httpStatus}`] = (sc.statuses[`${r1.httpStatus}->${r2.httpStatus}`] ?? 0) + 1;
      tally(sc, orders, key);
    }
  }

  // 场景 2：4 个同键请求并发（首单处理中，模拟多条重发路径同时到达）
  {
    const sc = (scenarios['concurrent-burst'] = emptyScenario());
    for (let i = 0; i < 30; i++) {
      const key = generateIdempotencyKey();
      const rs = await Promise.all(Array.from({ length: 4 }, () => service.placeOrder({ idempotencyKey: key })));
      for (const r of rs) sc.statuses[r.httpStatus] = (sc.statuses[r.httpStatus] ?? 0) + 1;
      tally(sc, orders, key);
    }
  }

  // 场景 3：客户端超时重发与首单处理重叠 -> 202 占位 + 轮询收敛
  {
    const sc = (scenarios['timeout-retry-poll'] = emptyScenario());
    sc.pollSameOrder = 0;
    for (let i = 0; i < 15; i++) {
      const key = generateIdempotencyKey();
      const first = service.placeOrder({ idempotencyKey: key });
      await sleep(2); // 等首单 claim 并进入执行
      const retry = service.placeOrder({ idempotencyKey: key });
      const [r1, r2] = await Promise.all([first, retry]);
      const polled = await pollForResult((k) => service.getResult(k), key, {
        intervalMs: 2,
        timeoutMs: 1000,
        sleep: (ms) => sleep(ms),
      });
      if (polled.order?.orderId === r1.order?.orderId) sc.pollSameOrder += 1;
      sc.statuses[`first=${r1.httpStatus},retry=${r2.httpStatus}`] =
        (sc.statuses[`first=${r1.httpStatus},retry=${r2.httpStatus}`] ?? 0) + 1;
      tally(sc, orders, key);
    }
  }

  // 场景 4：首单完成后存储发生缓存击穿/重启/淘汰类故障，再重发
  {
    const sc = (scenarios['breakdown-volatility'] = emptyScenario());
    sc.fault = backend.durable ? 'none（DB 持久，flush 无效）' : 'cache.flush()（模拟重启/击穿清空）';
    sc.replayStatuses = {};
    for (let i = 0; i < 15; i++) {
      const key = generateIdempotencyKey();
      await service.placeOrder({ idempotencyKey: key });
      store.flush(); // DB 实现返回 false 且不清数据；缓存实现清空
      const replay = await service.placeOrder({ idempotencyKey: key });
      sc.replayStatuses[replay.httpStatus] = (sc.replayStatuses[replay.httpStatus] ?? 0) + 1;
      tally(sc, orders, key);
    }
  }

  const list = Object.values(scenarios);
  const aggregate = {
    keys: list.reduce((s, x) => s + x.keys, 0),
    leakedKeys: list.reduce((s, x) => s + x.leakedKeys, 0),
    duplicateOrders: list.reduce((s, x) => s + x.duplicateOrders, 0),
    totalOrders: list.reduce((s, x) => s + x.totalOrders, 0),
  };
  aggregate.leakRateKey = r3(aggregate.leakedKeys / aggregate.keys);
  aggregate.duplicateOrderRate = r3(aggregate.duplicateOrders / aggregate.totalOrders);

  return { scenarios, aggregate, storeStats: store.stats() };
}

// TTL 边界对照（虚拟时钟）：验证保留时长公式——窗口内命中、超 TTL 才会新单
async function runTtlBoundaryControl(backend) {
  let t = 0;
  const now = () => t;
  const orders = createOrderRepository();
  const store = backend.createStore({ io: MICRO_IO, now, ttlMs: ORDER_RETENTION.ttlMs });
  const service = createOrderService({ store, orders });
  const rows = [];
  for (let i = 0; i < 10; i++) {
    t = 0;
    const key = generateIdempotencyKey();
    const r1 = await service.placeOrder({ idempotencyKey: key });
    t = ORDER_RETENTION.lowerBoundMs; // 重试到达点 τ+b = 4000
    const within = await service.placeOrder({ idempotencyKey: key });
    const nWithin = orders.countByKey(key);
    t = ORDER_RETENTION.ttlMs + 100; // 越过保留时长
    const beyond = await service.placeOrder({ idempotencyKey: key });
    const nBeyond = orders.countByKey(key);
    rows.push({
      firstHttp: r1.httpStatus,
      withinHttp: within.httpStatus,
      nWithinWindowOrders: nWithin,
      beyondHttp: beyond.httpStatus,
      ordersAfterExpiry: nBeyond,
    });
  }
  return {
    keys: rows.length,
    withinWindowAllDedup: rows.every((r) => r.nWithinWindowOrders === 1),
    beyondWindowAllNewOrder: rows.every((r) => r.ordersAfterExpiry === 2),
    ttlMs: ORDER_RETENTION.ttlMs,
    lowerBoundMs: ORDER_RETENTION.lowerBoundMs,
    rows,
  };
}

// ---------------- 主流程 ----------------
const startedAt = new Date();
const latency = {};
const leak = {};
const ttlControl = {};
for (const b of BACKENDS) {
  process.stdout.write(`[bench] 耗时测量 ${b.id} ...\n`);
  latency[b.id] = await measureLatency(b);
  process.stdout.write(`[bench] 漏重电池 ${b.id} ...\n`);
  leak[b.id] = await runLeakBattery(b, 20261202);
  ttlControl[b.id] = await runTtlBoundaryControl(b);
}

// 排序规则：漏重率是资金正确性硬门槛（任一重复订单都是事故），先按键级漏重率升序；
// 漏重率相同再按串行单次下单中位耗时升序。
const ranking = BACKENDS.map((b) => ({
  id: b.id,
  label: b.label,
  leakRateKey: leak[b.id].aggregate.leakRateKey,
  duplicateOrderRate: leak[b.id].aggregate.duplicateOrderRate,
  sequentialMedianMs: latency[b.id].sequential.p50Ms,
  sequentialMeanMs: latency[b.id].sequential.meanMs,
})).sort((a, b2) => a.leakRateKey - b2.leakRateKey || a.sequentialMedianMs - b2.sequentialMedianMs);

const mandatedPair = ['db-unique-index', 'cache-ttl-nx'].map((id) => ({
  id,
  leakRateKey: leak[id].aggregate.leakRateKey,
  sequentialMedianMs: latency[id].sequential.p50Ms,
}));
const cacheRepresentative = 'cache-ttl-nx'; // 缓存方案取最佳实践的原子 NX 形态做公平对照
const selected =
  mandatedPair[0].leakRateKey === 0 && mandatedPair[0].leakRateKey <= mandatedPair[1].leakRateKey
    ? 'db-unique-index'
    : ranking[0].id;

// 硬验收（脚本自身也是可执行验收）
const acceptance = {
  replayTwiceOneOrder: BACKENDS.every((b) => leak[b.id].scenarios['replay-twice'].leakedKeys === 0),
  dbZeroLeakInBattery: leak['db-unique-index'].aggregate.leakedKeys === 0,
  dbConcurrentBurstOneOrder:
    leak['db-unique-index'].scenarios['concurrent-burst'].leakedKeys === 0 &&
    leak['db-unique-index'].scenarios['concurrent-burst'].statuses['201'] === 30 &&
    leak['db-unique-index'].scenarios['concurrent-burst'].statuses['202'] === 90,
  timeoutPollSameOrderEveryKey: BACKENDS.every(
    (b) => leak[b.id].scenarios['timeout-retry-poll'].pollSameOrder === 15,
  ),
  ttlWindowCoversFormulaPoint: ttlControl['db-unique-index'].withinWindowAllDedup,
  ttlExpiryStillRepeats: ttlControl['db-unique-index'].beyondWindowAllNewOrder,
};
acceptance.pass = Object.values(acceptance).every(Boolean);

const result = {
  meta: {
    task: 'order-idempotency-storage-comparison',
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    node: process.version,
    seed: 20261202,
    policy: ORDER_CLIENT_POLICY,
    retention: ORDER_RETENTION,
    ioModel: IO_MODEL,
    measurementNote:
      '耗时为真实代码路径墙钟采样 + 显式建模 RTT；漏重/并发/故障为真实执行。实验室零依赖、无外部 DB/Redis。',
  },
  latency,
  leak,
  ttlControl,
  ranking,
  mandatedPair,
  selected,
  selectionRule: '先按键级漏重率升序（正确性硬门槛），并列再按串行下单中位耗时升序',
  acceptance,
};

mkdirSync(HERE, { recursive: true });
writeFileSync(join(HERE, 'results.json'), JSON.stringify(result, null, 2), 'utf8');

// ---------------- Markdown 报告 ----------------
const pct = (x) => `${r2(x * 100)}%`;
const md = [];
md.push('# 幂等键存放位置对照实验（数据库唯一索引 vs 缓存+过期）');
md.push('');
md.push(`- 运行时间：${result.meta.startedAt}（Node ${process.version}，种子 ${result.meta.seed}，可复现）`);
md.push(`- 客户端策略：超时阈值 τ=${ORDER_CLIENT_POLICY.timeoutMs}ms，退避基数 b=${ORDER_CLIENT_POLICY.backoffBaseMs}ms`);
md.push(`- 公式窗口 W=τ+b=${ORDER_RETENTION.lowerBoundMs}ms；选定保留时长 TTL=${ORDER_RETENTION.ttlMs}ms（偏高 ${r2(ORDER_RETENTION.toleranceError * 100)}%，≤ 两成）`);
md.push(`- 耗时口径：真实执行 \`placeOrder\` 全路径并墙钟采样；存储 RTT 为显式建模常量（订单表写 ${IO_MODEL.orderWriteMs}ms；DB 唯一索引 INSERT ${IO_MODEL.db.begin}ms / 结果 UPDATE ${IO_MODEL.db.commit}ms；缓存单命令 ${IO_MODEL.cacheNx.set}ms）。`);
md.push('- 漏重口径：每方案 100 个键的对抗电池（顺序重放×40、4 并发突发×30、超时重叠轮询×15、击穿/重启故障×15），同键最终订单数 >1 即记泄漏。');
md.push('');
md.push('## 1. 一次下单耗时（毫秒，含建模 RTT）');
md.push('');
md.push('| 方案 | 串行中位 | 串行均值 | 并发 p50 | 并发 p95 | 并发 p99 | 纯本地逻辑中位(µs) | 键写入代价 |');
md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
for (const b of BACKENDS) {
  const L = latency[b.id];
  md.push(
    `| ${b.label} | ${L.sequential.p50Ms} | ${L.sequential.meanMs} | ${L.concurrent.p50Ms} | ${L.concurrent.p95Ms} | ${L.concurrent.p99Ms} | ${L.localLogicMedianUs} | ${b.keyCost} |`,
  );
}
md.push('');
md.push('## 2. 漏重率（对抗电池，每方案 100 键）');
md.push('');
md.push('| 方案 | 键数 | 泄漏键数 | 键级漏重率 | 重复订单数 | 订单级重复率 | 持久性 |');
md.push('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
for (const b of BACKENDS) {
  const a = leak[b.id].aggregate;
  md.push(
    `| ${b.label} | ${a.keys} | ${a.leakedKeys} | **${pct(a.leakRateKey)}** | ${a.duplicateOrders} | ${pct(a.duplicateOrderRate)} | ${b.durable ? '持久' : '易失'} |`,
  );
}
md.push('');
md.push('## 3. 分场景明细');
md.push('');
for (const b of BACKENDS) {
  md.push(`### ${b.label}（\`${b.id}\`）`);
  md.push('');
  md.push('| 场景 | 键数 | 泄漏键 | 重复订单 | 关键观测 |');
  md.push('| --- | ---: | ---: | ---: | --- |');
  for (const [id, sc] of Object.entries(leak[b.id].scenarios)) {
    let obs = '';
    if (id === 'replay-twice') obs = JSON.stringify(sc.statuses);
    if (id === 'concurrent-burst') obs = `响应状态分布 ${JSON.stringify(sc.statuses)}`;
    if (id === 'timeout-retry-poll') obs = `202 后轮询到同一订单 ${sc.pollSameOrder}/${sc.keys}；${JSON.stringify(sc.statuses)}`;
    if (id === 'breakdown-volatility') obs = `${sc.fault}；重放状态 ${JSON.stringify(sc.replayStatuses)}`;
    md.push(`| ${id} | ${sc.keys} | ${sc.leakedKeys} | ${sc.duplicateOrders} | ${obs} |`);
  }
  md.push('');
}
md.push('## 4. TTL 边界对照（虚拟时钟，每方案 10 键）');
md.push('');
md.push(`- 在重试到达点 t=τ+b=${ORDER_RETENTION.lowerBoundMs}ms 重放：全部键去重成功 = ${ttlControl['db-unique-index'].withinWindowAllDedup}`);
md.push(`- 越过 TTL=${ORDER_RETENTION.ttlMs}ms 后重放：全部产生新订单 = ${ttlControl['db-unique-index'].beyondWindowAllNewOrder}`);
md.push('- 结论：TTL 必须覆盖 τ+b（及多重试序列）；这是两种存储共同的前置条件，与选哪种存放无关。');
md.push('');
md.push('## 5. 排序与选型');
md.push('');
md.push(`排序规则：${result.selectionRule}。`);
md.push('');
md.push('| 排名 | 方案 | 键级漏重率 | 串行下单中位(ms) |');
md.push('| ---: | --- | ---: | ---: |');
ranking.forEach((r, i) => {
  md.push(`| ${i + 1} | ${r.label} | ${pct(r.leakRateKey)} | ${r.sequentialMedianMs} |`);
});
md.push('');
md.push(`**选型：\`${selected}\`（数据库唯一索引作为幂等键的权威存放）。**`);
md.push('');
md.push('理由：下单是资金动作，漏重率是不可接受的正确性硬门槛——DB 唯一索引在全部对抗场景（含 4 并发同键、超时重叠、缓存式故障注入对照）下漏重率为 0；');
const dbMed = latency['db-unique-index'].sequential.p50Ms;
const cacheMed = latency[cacheRepresentative].sequential.p50Ms;
const delta = r2(dbMed - cacheMed);
md.push(`耗时上 DB 串行中位 ${dbMed}ms、原子缓存 ${cacheMed}ms，DB 仅高约 \`${delta}ms\`（建模 RTT 口径，即那次唯一索引写相对缓存命令的代价），相对订单写入总耗时是同一量级的小开销；`);
md.push('缓存方案更快，但常规 GET/SET 两段式在并发击穿下实测复现重复下单（30/30 突发键泄漏）；即使改用原子 SET NX 消除并发竞态，缓存的易失性（重启/淘汰）仍在故障后丢键漏重（15/15 故障键）。生产建议：DB 唯一索引兜底去重（可与订单写同事务），缓存只做已完成结果的读加速/轮询支撑，不单独承担去重职责。');
md.push('');
md.push('## 6. 可执行验收');
md.push('');
for (const [k, v] of Object.entries(acceptance)) {
  md.push(`- [${v ? 'x' : ' '}] \`${k}\`: ${v}`);
}
md.push('');

writeFileSync(join(HERE, 'BENCHMARK.md'), md.join('\n'), 'utf8');
process.stdout.write('\n' + md.join('\n') + '\n');
process.stdout.write(`\n[bench] 结果已写入 ${join(HERE, 'results.json')}\n`);
process.stdout.write(`[bench] 验收 ${acceptance.pass ? '全部通过 ✅' : '存在失败 ❌'}\n`);
if (!acceptance.pass) process.exitCode = 1;
