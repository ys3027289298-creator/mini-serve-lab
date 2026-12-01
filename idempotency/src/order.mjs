
// 下单服务：审查对象是「下单接口直接写库、没有幂等键」。
// 现在的入口顺序：校验客户端键 -> store.begin 去重裁决 ->
//   done    : 直接回已有结果（同一订单号，replayed=true）
//   running : 立即回 202「已受理」占位 + pollUrl，客户端轮询（不报错、不阻塞）
//   claimed : 唯一一次真正写订单库，成功后 commit 结果；失败 fail 释放键
// 订单仓库自身仍按 idempotencyKey 留痕，便于核对「同键订单数」。
import { randomBytes } from 'node:crypto';

export const POLL_INTERVAL_MS = 50;

export class OrderRequestError extends Error {
  constructor(message, { status = 400 } = {}) {
    super(message);
    this.name = 'OrderRequestError';
    this.status = status;
  }
}

// 服务端只做基本格式校验；键的生成与随机性由客户端负责。
export function assertValidKey(key) {
  if (typeof key !== 'string') {
    throw new OrderRequestError('缺少幂等键 Idempotency-Key');
  }
  const k = key.trim();
  if (k.length < 8 || k.length > 200) {
    throw new OrderRequestError('幂等键长度需在 8..200 之间');
  }
  return k;
}

export function pollUrlFor(key) {
  return `/orders/idempotency/${encodeURIComponent(key)}`;
}

// 订单表（内存模拟）。原接口的「直接写库」就发生在 insert。
export function createOrderRepository({ now = () => Date.now(), newOrderId = () => `ord_${randomBytes(8).toString('hex')}` } = {}) {
  const orders = new Map();
  return {
    async insert(input) {
      const order = {
        orderId: newOrderId(),
        idempotencyKey: input.idempotencyKey,
        items: input.items ?? [],
        amount: input.amount ?? null,
        status: 'CREATED',
        createdAt: now(),
      };
      orders.set(order.orderId, order);
      return order;
    },
    get(orderId) {
      return orders.get(orderId) ?? null;
    },
    listByKey(key) {
      return [...orders.values()].filter((o) => o.idempotencyKey === key);
    },
    countByKey(key) {
      return this.listByKey(key).length;
    },
    all() {
      return [...orders.values()];
    },
    size() {
      return orders.size;
    },
  };
}

// createOrderService 把幂等层包在下单写库之外。
// execute 可注入（基准用它加建模的订单写 RTT / 并发闸门）。
export function createOrderService({ store, orders, now = () => Date.now(), execute, pollIntervalMs = POLL_INTERVAL_MS } = {}) {
  if (!store) throw new Error('store 必填');
  if (!orders) throw new Error('orders 必填');
  const runOrder = execute ?? ((req) => orders.insert(req));

  return {
    // POST /orders （请求头或体里带 idempotencyKey）
    async placeOrder(rawReq = {}) {
      const key = assertValidKey(rawReq.idempotencyKey ?? rawReq.idempotency_key ?? rawReq.headers?.['idempotency-key']);
      const decision = await store.begin(key);

      if (decision.status === 'done') {
        return {
          httpStatus: 200,
          ok: true,
          replayed: true,
          accepted: false,
          idempotencyKey: key,
          order: decision.result,
          pollUrl: pollUrlFor(key),
        };
      }

      if (decision.status === 'running') {
        // 折中方案：立刻给「已受理」占位，而不是返回 processing 错误（客户端会误判失败
        // 再重试、放大压力），也不阻塞等第一个请求（高并发会吃光连接池）。
        return {
          httpStatus: 202,
          ok: true,
          accepted: true,
          replayed: false,
          idempotencyKey: key,
          pollUrl: pollUrlFor(key),
          pollIntervalMs,
          message: '订单已受理，正在处理，请按 pollUrl 轮询结果',
        };
      }

      // claimed：本请求赢得去重裁决，执行真正的下单写库
      try {
        const order = await runOrder({ idempotencyKey: key, items: rawReq.items, amount: rawReq.amount });
        const summary = {
          orderId: order.orderId,
          status: order.status,
          items: order.items,
          amount: order.amount,
        };
        await store.commit(key, summary);
        return {
          httpStatus: 201,
          ok: true,
          replayed: false,
          accepted: false,
          idempotencyKey: key,
          order: summary,
          pollUrl: pollUrlFor(key),
        };
      } catch (err) {
        // 下单失败：释放键，客户端用同一键重试不会被「处理中」卡死
        await store.fail(key).catch(() => {});
        throw err;
      }
    },

    // GET /orders/idempotency/:key —— 占位响应的轮询目标
    async getResult(rawKey) {
      const key = assertValidKey(rawKey);
      const rec = await store.poll(key);
      if (!rec) {
        return { httpStatus: 404, ok: false, status: 'unknown', idempotencyKey: key };
      }
      if (rec.state === 'done') {
        return { httpStatus: 200, ok: true, status: 'done', idempotencyKey: key, order: rec.result };
      }
      return { httpStatus: 202, ok: true, status: 'processing', idempotencyKey: key, pollUrl: pollUrlFor(key) };
    },
  };
}

// 客户端轮询器：按 interval 反复 GET 结果，直到 done；404（键丢失/过期）抛出由上层决定重提。
export async function pollForResult(
  getResult,
  key,
  { intervalMs = 5, timeoutMs = 5000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {},
) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const res = await getResult(key);
    if (res.httpStatus === 200) return res;
    if (res.httpStatus === 404) {
      throw new OrderRequestError('幂等结果不存在（键已过期或被淘汰），可用同一键重新提交', { status: 404 });
    }
    if (now() >= deadline) {
      throw new OrderRequestError(`轮询 ${timeoutMs}ms 仍未拿到结果`, { status: 504 });
    }
    await sleep(intervalMs);
  }
}
