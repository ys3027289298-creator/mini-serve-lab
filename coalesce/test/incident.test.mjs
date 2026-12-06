
// 端到端事故复现：两个租户的订单页串单。
// 按题面的五个修复点顺序验证整条链路，而不是只测单个函数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueryCoalescer, buildQueryKey } from '../src/coalesce.mjs';
import { createCache } from '../../cache/src/cache.mjs';
import { createTrail } from '../../trail/src/trail.mjs';

const API = 'GET /api/orders';

// 用可控时钟模拟 60s 缓存窗口与排查保留窗口
function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

// 模拟事故中的订单接口：缓存（60s）在前，并发合并在后，下游按租户返回订单
function createOrderService({ cacheTtlMs = 60_000, retentionMs = 30 * 24 * 3600 * 1000, trail = null, cl } = {}) {
  const clock = cl ?? makeClock();
  const cache = createCache({ ttlMs: cacheTtlMs, now: clock.now });
  const coalescer = createQueryCoalescer({
    now: clock.now,
    retentionMs,
    logger: trail ? (e) => trail.record({ ...e, id: `${e.id}:${e.event}`, durMs: e.durMs ?? 1 }) : null,
  });
  const downstreamCalls = [];
  async function fetchOrders({ tenantId, userId, status = 'paid', page = 1 }) {
    const query = { tenantId, userId, status, page };
    return cache.getQuery(API, query, () =>
      coalescer.run({
        api: API,
        query,
        tenant: tenantId, // 租户同时来自鉴权上下文，合并层再校验一次
        traceId: `trace-${userId}`,
        fn: async () => {
          downstreamCalls.push({ tenantId, userId });
          await new Promise((r) => setTimeout(r, 2));
          return [{ orderId: `O-${tenantId}-${userId}`, tenantId, amount: 100 }];
        },
      })
    );
  }
  return { cache, coalescer, fetchOrders, downstreamCalls, clock };
}

test('事故全程：两租户并发请求不再串单，缓存键与合并键同构，60s 窗口内各自命中', async () => {
  const svc = createOrderService();
  // 同一时刻：租户 t1 的 u1 与租户 t2 的 u2 打开订单页（参数除租户外完全相同）
  const [ordersT1, ordersT2] = await Promise.all([
    svc.fetchOrders({ tenantId: 't1', userId: 'u1' }),
    svc.fetchOrders({ tenantId: 't2', userId: 'u2' }),
  ]);
  assert.equal(ordersT1[0].orderId, 'O-t1-u1');
  assert.equal(ordersT2[0].orderId, 'O-t2-u2');
  assert.equal(ordersT1[0].tenantId, 't1');
  assert.equal(ordersT2[0].tenantId, 't2');
  // 两个租户各真发一次下游
  assert.deepEqual(
    svc.downstreamCalls.map((c) => c.tenantId).sort(),
    ['t1', 't2']
  );

  // 60s 内重复访问：命中各自缓存，不新增下游调用，更不会拿到对方结果
  const againT1 = await svc.fetchOrders({ tenantId: 't1', userId: 'u1' });
  const againT2 = await svc.fetchOrders({ tenantId: 't2', userId: 'u2' });
  assert.equal(againT1[0].orderId, 'O-t1-u1');
  assert.equal(againT2[0].orderId, 'O-t2-u2');
  assert.equal(svc.downstreamCalls.length, 2);

  // 缓存键与合并键是同一份构造：缓存里恰好有两个租户键
  assert.equal(svc.cache.size(), 2);
  const keyT1 = svc.cache.queryKey(API, { tenantId: 't1', userId: 'u1', status: 'paid', page: 1 });
  const keyT2 = svc.cache.queryKey(API, { tenantId: 't2', userId: 'u2', status: 'paid', page: 1 });
  assert.notEqual(keyT1, keyT2);

  // 过 60s TTL 后 t1 重新加载，仍是 t1 自己的订单
  svc.clock.tick(61_000);
  const refreshed = await svc.fetchOrders({ tenantId: 't1', userId: 'u1' });
  assert.equal(refreshed[0].orderId, 'O-t1-u1');
  assert.equal(svc.downstreamCalls.length, 3);
  assert.deepEqual(svc.downstreamCalls[2].tenantId, 't1');
});

test('留痕反查：一次真实请求可反查所有受影响等待者，且日志系统里每个请求都有独立记录', async () => {
  const trail = createTrail({ sampleRate: 1, rand: () => 0 }); // 全保留
  const svc = createOrderService({ trail });
  const c = svc.coalescer;
  // 同一查询的三个并发调用：1 个发起者 + 2 个等待者（直接打合并层，
  // 对应故事里「接口合并层」的位置；缓存只存合并后的结果）
  const q = { tenantId: 't1', userId: 'u1', status: 'paid', page: 1 };
  const fn = async () => {
    svc.downstreamCalls.push({ tenantId: 't1', userId: 'u1' });
    await new Promise((r) => setTimeout(r, 5));
    return [{ orderId: 'O-t1-u1' }];
  };
  const results = await Promise.all([
    c.run({ id: 'req-leader', api: API, query: q, tenant: 't1', fn }),
    c.run({ id: 'req-waiter-1', api: API, query: q, tenant: 't1', fn }),
    c.run({ id: 'req-waiter-2', api: API, query: q, tenant: 't1', fn }),
  ]);
  assert.ok(results.every((r) => r[0].orderId === 'O-t1-u1'));
  // 下游只真发一次
  assert.equal(svc.downstreamCalls.length, 1);

  // 合并台账：1 个发起者 + 2 个等待者；反查发起者得到全部等待者
  const leaders = c.reuse.all().filter((r) => r.role === 'leader');
  assert.equal(leaders.length, 1);
  const leaderId = leaders[0].id;
  assert.equal(leaderId, 'req-leader');
  const waiters = c.reusedBy(leaderId);
  assert.deepEqual(waiters.map((w) => w.id).sort(), ['req-waiter-1', 'req-waiter-2']);
  assert.ok(waiters.every((w) => w.leaderId === leaderId));
  // 每个等待者都能正查到发起者
  for (const w of waiters) assert.equal(c.reusedFrom(w.id).id, leaderId);

  // 镜像到 trail 日志：三个请求 id 都有独立事件记录；每个等待者的
  // joined/shared 事件都带 reuseOf 关系（事件流，故按 joined 事件计数）
  const trailIds = new Set(trail.all().map((e) => String(e.id).split(':')[0]));
  assert.ok(trailIds.has('req-leader'));
  assert.ok(trailIds.has('req-waiter-1'));
  assert.ok(trailIds.has('req-waiter-2'));
  const joinedReuse = trail.all().filter((e) => e.event === 'waiter-joined' && e.reuseOf === 'req-leader');
  assert.equal(joinedReuse.length, 2);
});

test('超时角色与失败自愈在同一条链上生效', async () => {
  const svc = createOrderService();
  // 直接用合并器构造「领导者慢、等待者预算短」的场景
  const c = svc.coalescer;
  const gate = { promise: null, resolve: null };
  gate.promise = new Promise((res) => { gate.resolve = res; });
  const leaderP = c.run({
    id: 'slow-leader', api: API, query: { tenantId: 't9', userId: 'u9' },
    leaderAttempts: 1, leaderTimeoutMs: 5000,
    fn: () => gate.promise,
  });
  const waiterP = c.run({
    id: 'impatient-waiter', api: API, query: { tenantId: 't9', userId: 'u9' },
    waiterTimeoutMs: 15,
    fn: async () => 'waiter-own',
  });
  await assert.rejects(waiterP, (e) => e.role === 'waiter' && e.code === 'COALESCE_TIMEOUT');
  gate.resolve('slow-leader-ok');
  assert.equal(await leaderP, 'slow-leader-ok');

  // 领导者失败 -> 等待者自重试成功
  const c2 = createQueryCoalescer({ sleep: async () => {} });
  const lp = c2.run({
    id: 'bad-leader', api: API, query: { tenantId: 't8', userId: 'u8' }, leaderAttempts: 1,
    fn: async () => { throw new Error('tenant-a-downstream-failed'); },
  });
  const wp = c2.run({
    id: 'rescue-waiter', api: API, query: { tenantId: 't8', userId: 'u8' },
    fn: async () => 'tenant-b-query-can-succeed',
  });
  await assert.rejects(lp, /tenant-a-downstream-failed/);
  assert.equal(await wp, 'tenant-b-query-can-succeed');
});

test('旧的错误键构造会让跨租户碰撞；新 AST 键结构性消除该碰撞', () => {
  // 复现事故里的键构造错误：键 = 接口名（参数维度整段缺失）
  const buggyKey = (api) => api;
  const qT1 = { tenantId: 't1', userId: 'u1' };
  const qT2 = { tenantId: 't2', userId: 'u2' };
  assert.equal(buggyKey(API), buggyKey(API)); // 旧构造下两租户同键 -> 串单
  // 新构造
  assert.notEqual(buildQueryKey(API, qT1), buildQueryKey(API, qT2));
});
