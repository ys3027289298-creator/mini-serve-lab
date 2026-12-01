
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createOrderService,
  createOrderRepository,
  pollForResult,
  OrderRequestError,
} from '../src/order.mjs';
import { createDbUniqueStore, createCacheTtlStore } from '../src/stores.mjs';
import { createOrderClient } from '../src/client.mjs';
import { createIntentStorage } from '../src/key.mjs';
import { ORDER_RETENTION } from '../src/retention.mjs';

const microIo = async () => {};
const noSleep = async () => {};
const later = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ Store, storeOpts = {}, execute } = {}) {
  const orders = createOrderRepository();
  const store = Store({ io: microIo, ttlMs: ORDER_RETENTION.ttlMs, ...storeOpts });
  const service = createOrderService({ store, orders, execute });
  return { service, orders, store };
}

// 题目硬性验收：同一串重发请求重放两次 -> 同样的订单数（=1）、同一订单号
for (const [name, Store, mode] of [
  ['db-unique-index', createDbUniqueStore, undefined],
  ['cache-ttl-nx', createCacheTtlStore, 'nx'],
  ['cache-ttl-getset(顺序重放)', createCacheTtlStore, 'getset'],
]) {
  test(`验收[${name}] 同一键重放两次：订单数恒为 1，订单号相同`, async () => {
    const { service, orders } = setup({ Store, storeOpts: mode ? { mode } : {} });
    const key = 'idem_replay_twice_key_01';
    const r1 = await service.placeOrder({ idempotencyKey: key, items: [{ sku: 'book', qty: 1 }], amount: 3900 });
    const r2 = await service.placeOrder({ idempotencyKey: key, items: [{ sku: 'book', qty: 1 }], amount: 3900 });

    assert.equal(r1.httpStatus, 201, '首次应创建');
    assert.equal(r2.httpStatus, 200, '重放应命中已有结果');
    assert.equal(r2.replayed, true);
    assert.equal(r1.order.orderId, r2.order.orderId);
    assert.equal(orders.countByKey(key), 1, '同键两次请求只能有一笔订单');
    assert.equal(orders.size(), 1);
  });
}

test('DB：4 个同键并发请求只下一单；并发者立即收到 202 占位并轮询到同一结果', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const { service, orders } = setup({
    Store: createDbUniqueStore,
    execute: async (req) => {
      await gate; // 模拟第一单还在写库
      return orders.insert(req);
    },
  });
  const key = 'idem_concurrent_burst_db_1';

  const first = service.placeOrder({ idempotencyKey: key, amount: 100 });
  await later(5); // 等 first 完成 claim 并进入执行（停在 gate）

  const concurrent = await Promise.all(
    [1, 2, 3].map(() => service.placeOrder({ idempotencyKey: key, amount: 100 })),
  );
  assert.equal(orders.size(), 0, 'gate 未释放前不应有订单落库');
  for (const r of concurrent) {
    assert.equal(r.httpStatus, 202);
    assert.equal(r.accepted, true);
    assert.match(r.pollUrl, /^\/orders\/idempotency\//);
  }

  releaseGate();
  const r1 = await first;
  assert.equal(r1.httpStatus, 201);

  const polled = await pollForResult((k) => service.getResult(k), key, {
    intervalMs: 2,
    timeoutMs: 500,
    sleep: noSleep,
  });
  assert.equal(polled.httpStatus, 200);
  assert.equal(polled.status, 'done');
  assert.equal(polled.order.orderId, r1.order.orderId);
  assert.equal(orders.countByKey(key), 1);

  const replay = await service.placeOrder({ idempotencyKey: key });
  assert.equal(replay.httpStatus, 200);
  assert.equal(replay.order.orderId, r1.order.orderId);
  assert.equal(orders.countByKey(key), 1);
});

test('缓存 get/set 两段式：4 并发同键全部执行 -> 4 笔订单（击穿漏重的真实复现）', async () => {
  const { service, orders } = setup({
    Store: createCacheTtlStore,
    storeOpts: { mode: 'getset' },
    execute: async (req) => {
      await later(5);
      return orders.insert(req);
    },
  });
  const key = 'idem_concurrent_burst_cache_gs';
  const results = await Promise.all(
    Array.from({ length: 4 }, () => service.placeOrder({ idempotencyKey: key })),
  );
  assert.deepEqual(results.map((r) => r.httpStatus).sort(), [201, 201, 201, 201]);
  assert.equal(orders.countByKey(key), 4);
});

test('缓存原子 NX：4 并发同键 -> 1 笔 201 + 3 个 202，轮询收敛同一订单', async () => {
  const { service, orders } = setup({
    Store: createCacheTtlStore,
    storeOpts: { mode: 'nx' },
    execute: async (req) => {
      await later(8);
      return orders.insert(req);
    },
  });
  const key = 'idem_concurrent_burst_cache_nx';
  const results = await Promise.all(
    Array.from({ length: 4 }, () => service.placeOrder({ idempotencyKey: key })),
  );
  const created = results.filter((r) => r.httpStatus === 201);
  const accepted = results.filter((r) => r.httpStatus === 202);
  assert.equal(created.length, 1);
  assert.equal(accepted.length, 3);
  const polled = await pollForResult((k) => service.getResult(k), key, {
    intervalMs: 2,
    timeoutMs: 500,
    sleep: noSleep,
  });
  assert.equal(polled.order.orderId, created[0].order.orderId);
  assert.equal(orders.countByKey(key), 1);
});

test('超时重发与首单处理重叠：重试拿到 202，轮询得到首单结果，不重复下单', async () => {
  const { service, orders } = setup({
    Store: createDbUniqueStore,
    execute: async (req) => {
      await later(25); // 服务端处理较慢，客户端会先超时
      return orders.insert(req);
    },
  });
  const key = 'idem_timeout_overlap_001';
  const first = service.placeOrder({ idempotencyKey: key });
  await later(2); // 确保首单已 claim 并在执行中
  const retry = service.placeOrder({ idempotencyKey: key }); // 客户端超时后的同键重发
  const [r1, r2] = await Promise.all([first, retry]);
  assert.equal(r1.httpStatus, 201);
  assert.equal(r2.httpStatus, 202);
  const polled = await pollForResult((k) => service.getResult(k), key, {
    intervalMs: 2,
    timeoutMs: 1000,
    sleep: async (ms) => later(ms),
  });
  assert.equal(polled.order.orderId, r1.order.orderId);
  assert.equal(orders.countByKey(key), 1);
});

test('下单执行失败：键被释放，同键重试成功，最终仅 1 笔订单', async () => {
  const orders = createOrderRepository();
  const store = createDbUniqueStore({ io: microIo });
  let attempts = 0;
  const service = createOrderService({
    store,
    orders,
    execute: async (req) => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('订单库写入失败'), { status: 500 });
      return orders.insert(req);
    },
  });
  const key = 'idem_fail_release_key_01';
  await assert.rejects(() => service.placeOrder({ idempotencyKey: key }), /订单库写入失败/);
  assert.equal(store.size(), 0);
  const retry = await service.placeOrder({ idempotencyKey: key });
  assert.equal(retry.httpStatus, 201);
  assert.equal(attempts, 2);
  assert.equal(orders.countByKey(key), 1);
});

test('缺少/非法幂等键 -> 400 类错误，不触达存储与订单库', async () => {
  const { service, orders, store } = setup({ Store: createDbUniqueStore });
  await assert.rejects(() => service.placeOrder({}), OrderRequestError);
  await assert.rejects(() => service.placeOrder({ idempotencyKey: 'short' }), /长度/);
  assert.equal(orders.size(), 0);
  assert.equal(store.size(), 0);
});

test('保留时长窗口（虚拟时钟）：τ+b=4000 时刻重放仍命中；超过 TTL=4400 才会新单', async () => {
  let t = 0;
  const { service, orders } = setup({
    Store: createDbUniqueStore,
    storeOpts: { now: () => t, ttlMs: ORDER_RETENTION.ttlMs },
  });
  const key = 'idem_ttl_window_virtual_1';
  const r1 = await service.placeOrder({ idempotencyKey: key });
  assert.equal(r1.httpStatus, 201);

  t = ORDER_RETENTION.lowerBoundMs; // 4000 = 超时阈值 + 退避基数（重试到达点）
  const r2 = await service.placeOrder({ idempotencyKey: key });
  assert.equal(r2.httpStatus, 200, '窗口内重放必须命中');
  assert.equal(orders.countByKey(key), 1);

  t = ORDER_RETENTION.ttlMs + 100; // 4500 > 4400，键已过期
  const r3 = await service.placeOrder({ idempotencyKey: key });
  assert.equal(r3.httpStatus, 201, '窗口外重放无法去重（这正是 TTL 必须覆盖重试窗口的原因）');
  assert.equal(orders.countByKey(key), 2);
});

test('客户端链路：点击瞬间生成键；刷新恢复同一键；超时重试沿用同键且服务端只成一单', async () => {
  const orders = createOrderRepository();
  const store = createDbUniqueStore({ io: microIo });
  const service = createOrderService({ store, orders });
  const storage = createIntentStorage();
  const seenKeys = [];

  const transport = {
    async postOrder(req) {
      seenKeys.push(req.idempotencyKey);
      if (seenKeys.length === 1) {
        await new Promise(() => {}); // 第一次请求挂起，靠客户端超时阈值触发 408 重试
      }
      return service.placeOrder(req);
    },
  };

  // 点击发生在「旧页面」
  const oldClient = createOrderClient({ transport, storage, retrySleep: noSleep });
  const intent = oldClient.click({ items: [{ sku: 'x', qty: 2 }] });
  assert.match(intent.idempotencyKey, /^idem_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  // 刷新页面：新客户端实例 + 同一个 sessionStorage
  const newClient = createOrderClient({ transport, storage, retrySleep: noSleep });
  const restored = newClient.restore();
  assert.equal(restored.idempotencyKey, intent.idempotencyKey);

  // 刷新后重提：第一次传输挂起 -> 20ms 超时 -> 同键重试成功
  const res = await newClient.submit(
    { amount: 199 },
    { timeoutMs: 20, attempts: 2, base: 1, factor: 1 },
  );
  assert.equal(res.httpStatus, 201);
  assert.equal(seenKeys.length, 2, '首发超时 + 一次重试');
  assert.ok(seenKeys.every((k) => k === intent.idempotencyKey), '所有重发必须携带点击时的同一个键');
  assert.equal(orders.countByKey(intent.idempotencyKey), 1);
});

test('客户端链路：正常提交后再次 submit（用户重提）复用键，服务端去重', async () => {
  const orders = createOrderRepository();
  const service = createOrderService({ store: createDbUniqueStore({ io: microIo }), orders });
  const client = createOrderClient({
    transport: { postOrder: (req) => service.placeOrder(req) },
    storage: createIntentStorage(),
    retrySleep: noSleep,
  });
  client.click();
  const r1 = await client.submit({ amount: 10 });
  const r2 = await client.submit({ amount: 10 });
  assert.equal(r1.httpStatus, 201);
  assert.equal(r2.httpStatus, 200);
  assert.equal(r1.order.orderId, r2.order.orderId);
  assert.equal(orders.size(), 1);
});

test('轮询器：404（键丢失）抛出可识别错误', async () => {
  const service = createOrderService({
    store: createDbUniqueStore({ io: microIo }),
    orders: createOrderRepository(),
  });
  await assert.rejects(
    () => pollForResult((k) => service.getResult(k), 'idem_missing_key_0001', {
      intervalMs: 1,
      timeoutMs: 50,
      sleep: noSleep,
    }),
    /不存在/,
  );
});
