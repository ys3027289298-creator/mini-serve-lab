
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toPriceViewModel,
  canPlaceOrder,
  assertPriceConfirmed,
  createPriceConfirmer,
  createOrderGateway,
  createPriceReader,
  createPriceCache,
  PriceNotConfirmedError,
  PriceConfirmationError,
  PriceRevalidationError,
  PENDING_CONFIRMATION_LABEL,
  formatPrice,
  formatAge,
  roundMoney,
  ORDER_PRICE_PATH,
} from '../src/price.mjs';
import { HOUR_MS, MINUTE_MS } from '../src/price-tier.mjs';
import { mustRevalidate } from '../src/stale.mjs';

function makeClock(start = 1_760_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function staleResponse(over = {}) {
  return {
    priceState: 'stale', status: 'stale', degraded: true, stale: true,
    sku: 's1', category: 'campaign', tierId: 'hot', tierLabel: '限时活动/闪购',
    price: 99, currency: 'CNY',
    cachedAt: new Date(Date.now() - 3540_000).toISOString(),
    asOf: new Date().toISOString(),
    ageMs: 3540_000, ageSeconds: 3540,
    staleness: { ageMs: 3540_000, ageSeconds: 3540 },
    reason: 'bounded_stale', headers: { warning: 'x', age: '3540' },
    ...over,
  };
}

test('金额路径常量被 mustRevalidate 规则覆盖', () => {
  assert.equal(ORDER_PRICE_PATH, '/order/create');
  assert.equal(mustRevalidate(ORDER_PRICE_PATH), true);
  assert.equal(mustRevalidate('/pay/confirm'), true);
  assert.equal(mustRevalidate('/api/products/1'), false);
  assert.equal(mustRevalidate('/article/1'), false);
});

test('fresh 响应 -> 可购买视图，价格文本正确', () => {
  const vm = toPriceViewModel({
    priceState: 'fresh', sku: 's', price: 199, currency: 'CNY', ageSeconds: 0,
  });
  assert.equal(vm.uiState, 'price_ready');
  assert.equal(vm.purchasable, true);
  assert.equal(vm.confirmationRequired, false);
  assert.equal(vm.currentPrice, 199);
  assert.equal(vm.currentPriceText, '¥199.00');
  assert.equal(vm.label, null);
  assert.equal(canPlaceOrder(vm), true);
  assert.equal(assertPriceConfirmed(vm), true);
});

test('stale 响应 -> 明确的「价格待确认」陈旧状态且不可购买', () => {
  const vm = toPriceViewModel(staleResponse());
  assert.equal(vm.priceState, 'stale');
  assert.equal(vm.uiState, 'price_pending_confirmation');
  assert.equal(vm.label, PENDING_CONFIRMATION_LABEL, '界面文案必须是价格待确认');
  assert.equal(vm.badge, '价格待确认');
  assert.equal(vm.purchasable, false);
  assert.equal(vm.confirmationRequired, true);
  assert.equal(vm.currentPrice, null, '旧价不能成为可成交价格');
  assert.equal(vm.currentPriceText, null);
  assert.equal(vm.referencePrice, 99, '旧价仅作参考价保留');
  assert.equal(vm.referencePriceText, '¥99.00');
  assert.equal(vm.staleAgeText, '59 分钟');
  assert.equal(canPlaceOrder(vm), false);
  assert.throws(() => assertPriceConfirmed(vm), PriceNotConfirmedError);
  assert.throws(() => assertPriceConfirmed(vm), /价格尚未确认/);
});

test('unavailable 响应（秒杀禁降级/无缓存）同样进入待确认且无参考价', () => {
  const vm = toPriceViewModel({
    priceState: 'unavailable', sku: 'f', price: null, reason: 'tier_disallows_degradation',
    tierId: 'flash', ageSeconds: 3600,
  });
  assert.equal(vm.label, '价格待确认');
  assert.equal(vm.purchasable, false);
  assert.equal(vm.currentPrice, null);
  assert.equal(vm.referencePrice, null);
  assert.throws(() => assertPriceConfirmed(vm), PriceNotConfirmedError);
});

test('视图模型对非法响应/未知状态抛错而不是静默放行', () => {
  assert.throws(() => toPriceViewModel(null), /非法的价格响应/);
  assert.throws(() => toPriceViewModel({ priceState: 'weird' }), /未知价格状态/);
  assert.equal(canPlaceOrder(null), false);
  assert.throws(() => assertPriceConfirmed(null), PriceNotConfirmedError);
});

test('formatAge 与人读格式', () => {
  assert.equal(formatAge(30), '30 秒');
  assert.equal(formatAge(90), '1 分钟');
  assert.equal(formatAge(3540), '59 分钟');
  assert.equal(formatAge(3661), '1 小时 1 分');
});

test('roundMoney 消除浮点尾数', () => {
  assert.equal(roundMoney(99.99 * 3), 299.97);
  assert.equal(formatPrice(19.9), '¥19.90');
  assert.equal(formatPrice(NaN), '--');
});

test('确认动作：服务恢复后拿到 fresh 视图才放行', async () => {
  const clk = makeClock();
  const cache = createPriceCache({ now: clk.now });
  cache.set('c1', 99, { at: clk.now() - HOUR_MS });
  let fail = true;
  const reader = createPriceReader({
    cache, now: clk.now,
    fetchLivePrice: async () => {
      if (fail) throw new Error('down');
      return { price: 199 };
    },
  });
  const confirmer = createPriceConfirmer({ getPrice: reader.getPrice });

  // 服务仍故障：确认拿到 stale，抛 PriceConfirmationError，界面继续拦截。
  await assert.rejects(confirmer.confirm('c1', 'campaign'), PriceConfirmationError);
  const stillStale = await reader.getPrice('c1', 'campaign');
  assert.equal(stillStale.priceState, 'stale');
  assert.equal(canPlaceOrder(toPriceViewModel(stillStale)), false);

  // 服务恢复：再确认 -> fresh 可购买。
  fail = false;
  const vm = await confirmer.confirm('c1', 'campaign');
  assert.equal(vm.priceState, 'fresh');
  assert.equal(vm.purchasable, true);
  assert.equal(vm.currentPrice, 199);
  assert.equal(confirmer.inflightSize, 0);
});

test('并发确认合并为一次实时查询（去重）', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const reader = {
    getPrice: async () => {
      calls += 1;
      await gate;
      return { priceState: 'fresh', sku: 'k', price: 10, currency: 'CNY', ageSeconds: 0 };
    },
  };
  const confirmer = createPriceConfirmer({ getPrice: reader.getPrice });
  const p1 = confirmer.confirm('k', 'books');
  const p2 = confirmer.confirm('k', 'books');
  const p3 = confirmer.confirm('k', 'books');
  await new Promise((r) => setTimeout(r, 10)); // 等三个调用都进入在途表
  assert.equal(calls, 1, '三次并发确认只触发一次实时查询');
  assert.equal(confirmer.inflightSize, 1);
  release();
  const [a, b, c] = await Promise.all([p1, p2, p3]);
  assert.equal(calls, 1);
  assert.equal(a.currentPrice, 10);
  assert.equal(a, b, '并发调用共享同一个确认结果');
  assert.equal(b, c);
  assert.equal(confirmer.inflightSize, 0);
});

test('不同 sku 的确认不去重', async () => {
  let calls = 0;
  const confirmer = createPriceConfirmer({
    getPrice: async (sku) => { calls += 1; return { priceState: 'fresh', sku, price: 1, ageSeconds: 0 }; },
  });
  await Promise.all([confirmer.confirm('a', 'books'), confirmer.confirm('b', 'books')]);
  assert.equal(calls, 2);
});

test('服务端下单：客户端拿着旧活动价 99，服务端按实时价 199 成交并记录漂移', async () => {
  const gw = createOrderGateway({ fetchLivePrice: async () => ({ price: 199 }), now: makeClock().now });
  const order = await gw.placeOrder({
    sku: 'camp-1', quantity: 2, category: 'campaign',
    clientPrice: 99, clientPriceState: 'stale',
  });
  assert.equal(order.unitPrice, 199);
  assert.equal(order.totalAmount, 398);
  assert.equal(order.priceSource, 'live-revalidation');
  assert.equal(order.clientPrice, 99);
  assert.deepEqual(order.priceDrift, { clientPrice: 99, livePrice: 199, delta: 100 });
  assert.equal(gw.orders.length, 1);
  assert.ok(!Number.isNaN(Date.parse(order.pricedAt)));
});

test('服务端下单：客户端绕过界面直接传旧价/不传价都不影响成交价', async () => {
  const gw = createOrderGateway({ fetchLivePrice: async () => ({ price: 19.9 }) });
  const o1 = await gw.placeOrder({ sku: 'f', quantity: 1, clientPrice: 19.9 });
  assert.equal(o1.totalAmount, 19.9);
  assert.equal(o1.priceDrift, null);
  const o2 = await gw.placeOrder({ sku: 'f', quantity: 3 });
  assert.equal(o2.totalAmount, 59.7);
});

test('服务端下单：价格服务不可用 -> PriceRevalidationError 且不生成订单', async () => {
  const orders = [];
  const gw = createOrderGateway({
    orders,
    fetchLivePrice: async () => { throw new Error('price service down'); },
  });
  await assert.rejects(
    gw.placeOrder({ sku: 'flash-1', quantity: 1, category: 'flash-sale', clientPrice: 19.9 }),
    (err) => err instanceof PriceRevalidationError && err.code === 'PRICE_REVALIDATION_FAILED' && err.sku === 'flash-1',
  );
  assert.equal(orders.length, 0, '拒单时不得写入任何订单');
  assert.equal(gw.orders.length, 0);
});

test('服务端下单：非法数量/缺 sku 直接拒绝', async () => {
  const gw = createOrderGateway({ fetchLivePrice: async () => ({ price: 1 }) });
  await assert.rejects(gw.placeOrder({ sku: 's', quantity: 0 }), /正整数/);
  await assert.rejects(gw.placeOrder({ sku: 's', quantity: 1.5 }), /正整数/);
  await assert.rejects(gw.placeOrder({ quantity: 1 }), /缺少 sku/);
});

test('服务端下单：实时价非法时拒单而不是按脏价成交', async () => {
  const gw = createOrderGateway({ fetchLivePrice: async () => ({ price: -5 }) });
  await assert.rejects(gw.placeOrder({ sku: 's' }), /实时价格非法/);
  assert.equal(gw.orders.length, 0);
});

test('畸形实时价格响应（null/空串/布尔/数组/空 price）不得被强转成 0 元成交', async () => {
  const malformed = [null, '', false, [], { price: '' }, { price: null }, { price: 'abc' }, Number.MAX_VALUE, Infinity];
  for (const live of malformed) {
    const gw = createOrderGateway({ fetchLivePrice: async () => live });
    await assert.rejects(gw.placeOrder({ sku: 's' }), /实时价格非法/);
    assert.equal(gw.orders.length, 0, `畸形响应 ${JSON.stringify(live)} 不应产生订单`);
  }
  // 合法的数字 0（赠品）仍可正常成交。
  const gwFree = createOrderGateway({ fetchLivePrice: async () => ({ price: 0 }) });
  const free = await gwFree.placeOrder({ sku: 'free', quantity: 2 });
  assert.equal(free.unitPrice, 0);
  assert.equal(free.totalAmount, 0);
  assert.equal(gwFree.orders.length, 1);
});

test('垃圾 clientPrice 只影响漂移证据，不阻断按实时价成交', async () => {
  const gw = createOrderGateway({ fetchLivePrice: async () => ({ price: 199 }) });
  const o1 = await gw.placeOrder({ sku: 's', quantity: 1, clientPrice: 'abc' });
  assert.equal(o1.unitPrice, 199);
  assert.equal(o1.clientPrice, null);
  assert.equal(o1.priceDrift, null);
  const o2 = await gw.placeOrder({ sku: 's', quantity: 1, clientPrice: {} });
  assert.equal(o2.clientPrice, null);
  assert.equal(o2.priceDrift, null);
  const o3 = await gw.placeOrder({ sku: 's', quantity: 1, clientPrice: '99' });
  assert.equal(o3.clientPrice, 99);
  assert.deepEqual(o3.priceDrift, { clientPrice: 99, livePrice: 199, delta: 100 });
  assert.equal(gw.orders.length, 3);
});
