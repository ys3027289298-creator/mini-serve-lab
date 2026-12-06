
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCart, normalizeQty } from '../src/cart.mjs';
import { createProductCatalog } from '../src/catalog.mjs';
import {
  REASON,
  validateCart,
  checkout,
  placeOrder,
  cartValidationView,
  aggregateInvalid,
  CartCheckoutBlockedError,
} from '../src/checkout.mjs';

function makeClock(start = 1_765_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function seedCatalog() {
  return createProductCatalog([
    { sku: 'food-1', name: '临期酸奶', status: 'on_sale', price: 12.9 },
    { sku: 'rice-1', name: '五常大米 5kg', status: 'on_sale', price: 39.9 },
  ]);
}

// ---- 购物车本身 ----

test('加购记录快照与时间，同 sku 合并数量', () => {
  const cl = makeClock();
  const cart = createCart({ now: cl.now });
  const view1 = cart.add({ sku: 'food-1', name: '临期酸奶', price: 12.9, status: 'on_sale', qty: 1 });
  assert.equal(view1.totalQty, 1);
  assert.equal(cart.getLine('food-1').snapshot.status, 'on_sale');
  cl.tick(5000);
  cart.add({ sku: 'food-1', qty: 2 });
  const line = cart.getLine('food-1');
  assert.equal(line.qty, 3);
  assert.equal(line.addedAt, cl.now() - 5000);
});

test('数量必须是正整数，sku 必填', () => {
  assert.equal(normalizeQty(), 1);
  assert.throws(() => normalizeQty(0));
  assert.throws(() => normalizeQty(1.5));
  const cart = createCart();
  assert.throws(() => cart.add({ qty: 1 }), /sku/);
});

test('移除与清空', () => {
  const cart = createCart();
  cart.add({ sku: 'a' });
  cart.add({ sku: 'b' });
  assert.equal(cart.size(), 2);
  assert.equal(cart.remove('a'), true);
  assert.equal(cart.size(), 1);
  cart.clear();
  assert.equal(cart.size(), 0);
});

test('未校验条目状态为 unchecked', () => {
  const cart = createCart();
  cart.add({ sku: 'food-1' });
  const item = cart.view().items[0];
  assert.equal(item.state, 'unchecked');
  assert.equal(item.blocked, false);
  assert.equal(item.validation, null);
});

// ---- 逐件校验 ----

test('全部在售：报告 allValid，逐件 OK 且带当前商品数据', () => {
  const catalog = seedCatalog();
  const cart = createCart();
  cart.add({ sku: 'food-1', qty: 2 });
  cart.add({ sku: 'rice-1' });
  const report = validateCart(cart, { lookup: (sku) => catalog.get(sku) });
  assert.equal(report.total, 2);
  assert.equal(report.validCount, 2);
  assert.equal(report.invalidCount, 0);
  assert.equal(report.allValid, true);
  assert.equal(report.items[0].reason, REASON.OK);
  assert.equal(report.items[0].current.price, 12.9);
});

test('下架件：OFF_SHELF + 中文原因 + 结构化下架细节', () => {
  const cl = makeClock();
  const catalog = seedCatalog();
  catalog.delist('food-1', { reason: 'near_expiry_recall', at: cl.now() });
  const cart = createCart({ now: cl.now });
  cart.add({ sku: 'food-1', name: '临期酸奶', price: 12.9, status: 'on_sale' });

  const report = validateCart(cart, { lookup: (sku) => catalog.get(sku), now: cl.now });
  assert.equal(report.allValid, false);
  assert.equal(report.invalidCount, 1);
  const v = report.items[0];
  assert.equal(v.reason, REASON.OFF_SHELF);
  assert.equal(v.code, 'ITEM_OFF_SHELF');
  assert.match(v.message, /临期酸奶/);
  assert.match(v.message, /下架召回/);
  assert.equal(v.detail.offShelfReason, 'near_expiry_recall');
  assert.equal(v.detail.delistedAt, cl.now());
});

test('商品不存在：PRODUCT_NOT_FOUND', () => {
  const cart = createCart();
  cart.add({ sku: 'ghost', name: '消失的商品' });
  const report = validateCart(cart, { lookup: () => null });
  assert.equal(report.items[0].reason, REASON.NOT_FOUND);
  assert.match(report.items[0].message, /消失的商品/);
});

test('validateCart 也接受裸行数组', () => {
  const report = validateCart([{ sku: 'x' }], { lookup: () => ({ sku: 'x', status: 'on_sale', price: 1 }) });
  assert.equal(report.allValid, true);
});

test('缺少 lookup 直接抛错', () => {
  assert.throws(() => validateCart([], {}), /lookup/);
});

// ---- 回写 ----

test('校验结果回写购物车：视图逐件带出 state/reason/message', () => {
  const catalog = seedCatalog();
  catalog.delist('food-1', { reason: 'near_expiry_recall' });
  const cart = createCart();
  cart.add({ sku: 'food-1', name: '临期酸奶' });
  cart.add({ sku: 'rice-1', name: '五常大米' });

  const report = validateCart(cart, { lookup: (sku) => catalog.get(sku) });
  cart.writeBack(report);

  const view = cart.view();
  assert.equal(view.invalidCount, 1);
  const [food, rice] = view.items;
  assert.equal(food.state, 'invalid');
  assert.equal(food.blocked, true);
  assert.equal(food.validation.reason, 'OFF_SHELF');
  assert.match(food.validation.message, /下架/);
  assert.equal(rice.state, 'valid');

  const projected = cartValidationView(cart);
  assert.equal(projected.checked, true);
  assert.equal(projected.canCheckout, false);
  assert.equal(projected.invalidItems.length, 1);
  assert.equal(projected.invalidItems[0].sku, 'food-1');
  assert.equal(projected.invalidItems[0].reason, 'OFF_SHELF');
});

// ---- 结算闸门 ----

test('存在失效件：checkout 拦截、不创建订单、回写报告', async () => {
  const catalog = seedCatalog();
  catalog.delist('food-1', { reason: 'near_expiry_recall' });
  const cart = createCart();
  cart.add({ sku: 'food-1', name: '临期酸奶', qty: 3 });
  let orderCalls = 0;

  const result = await checkout(cart, {
    lookup: (sku) => catalog.get(sku),
    createOrder: async () => { orderCalls += 1; return { id: 'SHOULD-NOT-HAPPEN' }; },
  });

  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(result.code, 'CART_HAS_INVALID_ITEMS');
  assert.equal(result.order, null);
  assert.equal(orderCalls, 0);
  assert.equal(cart.getLine('food-1').validation.reason, 'OFF_SHELF');
});

test('全部有效：checkout 用当前商品数据下单，不信任快照价格', async () => {
  const catalog = seedCatalog();
  const cart = createCart();
  // 加购时快照价格是旧的 9.9（模拟加购后改价/缓存旧值）
  cart.add({ sku: 'rice-1', name: '五常大米 5kg', price: 9.9, status: 'on_sale', qty: 2 });

  let received;
  const result = await checkout(cart, {
    lookup: (sku) => catalog.get(sku),
    createOrder: async (order) => { received = order; return { id: 'ORD-1', ...order }; },
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'ORDER_CREATED');
  assert.equal(result.order.id, 'ORD-1');
  assert.equal(received.lines[0].price, 39.9, '订单行价格取自当前商品库而非加购快照');
  assert.equal(received.lines[0].qty, 2);
});

test('未注入 createOrder 时给出默认订单与金额', async () => {
  const catalog = seedCatalog();
  const cart = createCart();
  cart.add({ sku: 'food-1', qty: 2 }); // 12.9 * 2
  const result = await checkout(cart, { lookup: (sku) => catalog.get(sku) });
  assert.equal(result.ok, true);
  assert.equal(result.order.totalAmount, 25.8);
  assert.match(result.order.id, /^ORD-\d+$/);
});

test('placeOrder 异常风格：拦截时抛带报告的错误', async () => {
  const catalog = seedCatalog();
  catalog.delist('rice-1');
  const cart = createCart();
  cart.add({ sku: 'rice-1' });
  await assert.rejects(
    () => placeOrder(cart, { lookup: (sku) => catalog.get(sku) }),
    (err) => err instanceof CartCheckoutBlockedError && err.code === 'CART_HAS_INVALID_ITEMS' && err.report.invalidCount === 1,
  );
});

test('aggregateInvalid 跨车汇总退款赔偿清单', () => {
  const reports = [
    { items: [{ sku: 'food-1', ok: false, reason: 'OFF_SHELF', code: 'ITEM_OFF_SHELF', message: 'm1' }, { sku: 'rice-1', ok: true }] },
    { items: [{ sku: 'food-1', ok: false, reason: 'OFF_SHELF', code: 'ITEM_OFF_SHELF', message: 'm1' }] },
    { items: [{ sku: 'ghost', ok: false, reason: 'PRODUCT_NOT_FOUND', code: 'ITEM_NOT_FOUND', message: 'm2' }] },
  ];
  const agg = aggregateInvalid(reports);
  const food = agg.find((x) => x.sku === 'food-1');
  assert.equal(food.occurrences, 2);
  assert.equal(food.reason, 'OFF_SHELF');
  assert.equal(agg.length, 2);
});
