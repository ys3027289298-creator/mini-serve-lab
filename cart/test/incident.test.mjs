
// 端到端事故复现：一批临期食品下架后仍被下单（题面：四百多单，全部退款加赔偿）。
//
// 时间线：
//   t0      商品在售，详情页缓存（TTL 6h）首次加载，用户加购，快照为 on_sale
//   t0      运营在数据库下架该批次（只改状态，不通知缓存/购物车）
//   t0+2h   仍在 6h 缓存窗口内：详情照常展示、加购照常成功
//   旧结算  信任加购快照 -> 423 个订单全部成交（事故规模复现）
//   修复后  详情缓存命中前重验证；下单前最后一步逐件查商品库并回写
//           -> 423 个购物车全部拦截、0 订单，每车都能看到失效件与原因
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache } from '../../cache/src/cache.mjs';
import { createValidatedCache, refreshIntervalForWindow } from '../../revalidate/src/validated-cache.mjs';
import { createProductCatalog } from '../src/catalog.mjs';
import { createCart } from '../src/cart.mjs';
import { checkout, cartValidationView, aggregateInvalid } from '../src/checkout.mjs';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const INCIDENT_ORDERS = 423; // 题面"四百多单"
const FOOD_SKU = 'food-near-expiry-batch-20261201';
const RICE_SKU = 'rice-5kg';

function makeClock(start = 1_765_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function buildCatalog() {
  return createProductCatalog([
    { sku: FOOD_SKU, name: '临期酸奶（批次B20261201）', status: 'on_sale', price: 12.9 },
    { sku: RICE_SKU, name: '五常大米 5kg', status: 'on_sale', price: 39.9 },
  ]);
}

// 旧结算逻辑：直接用加购快照，不查商品库 —— 事故里的"按加购时状态算"
function naiveCheckoutFromSnapshot(cart, placed) {
  const lines = cart.lines().map((line) => ({
    sku: line.sku,
    name: line.name,
    qty: line.qty,
    status: line.snapshot.status,
    price: line.snapshot.price,
  }));
  const order = { id: `OLD-ORDER-${placed.length + 1}`, lines };
  placed.push(order);
  return order;
}

function validatorFor(catalog) {
  return async (sku) => {
    const p = catalog.get(sku);
    if (!p) return { valid: false, reason: 'NOT_FOUND', version: 0 };
    return {
      valid: p.status === 'on_sale',
      version: p.delistedAt ?? 0,
      reason: p.status === 'off_shelf' ? p.offShelfReason : null,
    };
  };
}

test('事故复现：6 小时缓存窗口 + 信任加购快照 -> 423 单全部卖出', async () => {
  const cl = makeClock();
  const catalog = buildCatalog();
  const detailCache = createCache({ ttlMs: SIX_HOURS_MS, now: cl.now });

  let detailLoads = 0;
  // 基线 createCache 的 loader 不接收 key
  const loadDetail = async () => { detailLoads += 1; return catalog.get(FOOD_SKU); };

  // 下架前：用户打开详情、加购
  const detailBefore = await detailCache.get(FOOD_SKU, loadDetail);
  assert.equal(detailBefore.status, 'on_sale');
  const firstCart = createCart({ now: cl.now });
  firstCart.add({ sku: FOOD_SKU, name: detailBefore.name, price: detailBefore.price, status: detailBefore.status });

  // 运营下架这批临期食品（数据库状态变更，缓存无通知）
  catalog.delist(FOOD_SKU, { reason: 'near_expiry_recall', at: cl.now() });

  // 两小时后：缓存窗口未过，详情页读到的仍是在售
  cl.tick(2 * 60 * 60 * 1000);
  const detailDuringWindow = await detailCache.get(FOOD_SKU, loadDetail);
  assert.equal(detailDuringWindow.status, 'on_sale');
  assert.equal(detailLoads, 1, '详情缓存全程未回源');

  // 加购照常成功（又一个用户）
  const anotherCart = createCart({ now: cl.now });
  const addView = anotherCart.add({
    sku: FOOD_SKU,
    name: detailDuringWindow.name,
    price: detailDuringWindow.price,
    status: detailDuringWindow.status,
  });
  assert.equal(addView.items[0].state, 'unchecked');

  // 旧链路规模化：423 个用户在窗口内加购并按快照结算
  const naiveOrders = [];
  for (let i = 0; i < INCIDENT_ORDERS; i += 1) {
    const cart = createCart({ now: cl.now });
    cart.add({ sku: FOOD_SKU, name: '临期酸奶（批次B20261201）', price: 12.9, status: 'on_sale' });
    naiveCheckoutFromSnapshot(cart, naiveOrders);
  }
  assert.equal(naiveOrders.length, INCIDENT_ORDERS);
  assert.ok(naiveOrders.every((o) => o.lines[0].status === 'on_sale'));
  // 反例量化：只依赖缓存过期，6 小时就是可下单窗口，窗口内 423 单全部漏出
  assert.equal(SIX_HOURS_MS / 3600_000, 6);
});

test('修复链路：详情缓存重验证 + 结算前重校验，423 车全部拦截且回写原因、0 订单', async () => {
  const cl = makeClock();
  const catalog = buildCatalog();

  // 详情层：带重验证的缓存，校验器按可接受窗口 W=60s 刷新
  const W = 60_000;
  const detailCache = createValidatedCache({
    now: cl.now,
    ttlMs: SIX_HOURS_MS,
    validatorIntervalMs: refreshIntervalForWindow(W),
    fetchValidator: validatorFor(catalog),
  });

  let detailLoads = 0;
  const loadDetail = async (sku) => { detailLoads += 1; return catalog.get(sku); };
  await detailCache.get(FOOD_SKU, loadDetail);

  // 下架发生
  catalog.delist(FOOD_SKU, { reason: 'near_expiry_recall', at: cl.now() });

  // 主闸门在结算：即便详情缓存还处在 W 的有界陈旧内，结算也实时查库
  cl.tick(W - 1); // 距下架 59.999s，详情校验器快照可能尚未刷新

  const blockedReports = [];
  const blockedCarts = [];
  const fixedOrders = [];

  for (let i = 0; i < INCIDENT_ORDERS; i += 1) {
    // 用户看到的详情可能来自（仍陈旧的）缓存；加购快照也是旧的
    const detail = await detailCache.get(FOOD_SKU, loadDetail);
    const cart = createCart({ now: cl.now });
    cart.add({ sku: FOOD_SKU, name: detail.name, price: detail.price, status: detail.status });

    const result = await checkout(cart, {
      now: cl.now,
      lookup: (sku) => catalog.get(sku), // 下单前最后一步：查权威库，不信快照
      createOrder: async (order) => { fixedOrders.push(order); return { id: `FIXED-${fixedOrders.length + 1}` }; },
    });

    assert.equal(result.ok, false, `第 ${i + 1} 车必须被拦截`);
    assert.equal(result.blocked, true);
    assert.equal(result.order, null);
    assert.equal(result.report.invalidCount, 1);
    const verdict = result.report.items[0];
    assert.equal(verdict.sku, FOOD_SKU);
    assert.equal(verdict.reason, 'OFF_SHELF');
    assert.equal(verdict.detail.offShelfReason, 'near_expiry_recall');
    assert.match(verdict.message, /临期酸奶/);
    assert.match(verdict.message, /下架召回/);

    // 回写已落到购物车：用户端视图能看到哪件失效、为什么
    const view = cartValidationView(cart);
    assert.equal(view.invalidItems.length, 1);
    assert.equal(view.invalidItems[0].sku, FOOD_SKU);
    assert.equal(view.invalidItems[0].reason, 'OFF_SHELF');
    assert.ok(view.invalidItems[0].message.length > 0);

    blockedReports.push(result.report);
    blockedCarts.push(cart);
  }

  assert.equal(fixedOrders.length, 0, '修复后不产生任何订单');
  assert.equal(blockedReports.length, INCIDENT_ORDERS);

  // 退款+赔偿批次清单：按 sku 聚合，423 次失效全部指向同一批次
  const remediation = aggregateInvalid(blockedReports);
  assert.equal(remediation.length, 1);
  assert.equal(remediation[0].sku, FOOD_SKU);
  assert.equal(remediation[0].reason, 'OFF_SHELF');
  assert.equal(remediation[0].occurrences, INCIDENT_ORDERS);

  // 详情缓存层在到达刷新间隔后也切换到下架状态（两道防线各自成立）
  cl.tick(1);
  const detailAfterWindow = await detailCache.get(FOOD_SKU, loadDetail);
  assert.equal(detailAfterWindow.status, 'off_shelf');
});

test('纵深防御：用仍陈旧的 6 小时基线缓存渲染并加购，结算照样拦截', async () => {
  const cl = makeClock();
  const catalog = buildCatalog();
  // 故意使用没有重验证的基线缓存（事故中的详情页读法）
  const staleDetailCache = createCache({ ttlMs: SIX_HOURS_MS, now: cl.now });
  const loadDetail = async () => catalog.get(FOOD_SKU);

  const detail = await staleDetailCache.get(FOOD_SKU, loadDetail);
  catalog.delist(FOOD_SKU, { reason: 'near_expiry_recall', at: cl.now() });
  cl.tick(3 * 3600_000); // 3 小时后，缓存里还是在售

  const staleDetail = await staleDetailCache.get(FOOD_SKU, loadDetail);
  assert.equal(staleDetail.status, 'on_sale');

  const cart = createCart({ now: cl.now });
  cart.add({ sku: FOOD_SKU, name: staleDetail.name, price: staleDetail.price, status: staleDetail.status });

  const result = await checkout(cart, { lookup: (sku) => catalog.get(sku) });
  assert.equal(result.ok, false);
  assert.equal(result.report.items[0].reason, 'OFF_SHELF');
  assert.equal(cart.view().invalidCount, 1);
});

test('混合购物车：失效件拦截整单，健康件不受影响；只有健康件时正常下单', async () => {
  const catalog = buildCatalog();
  catalog.delist(FOOD_SKU, { reason: 'near_expiry_recall' });

  // 一车同时含下架临期食品与正常大米
  const mixed = createCart();
  mixed.add({ sku: FOOD_SKU, name: '临期酸奶', price: 12.9 });
  mixed.add({ sku: RICE_SKU, name: '五常大米 5kg', price: 39.9, qty: 1 });

  const blocked = await checkout(mixed, { lookup: (sku) => catalog.get(sku) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.report.total, 2);
  assert.equal(blocked.report.validCount, 1);
  assert.equal(blocked.report.invalidCount, 1);
  const [foodVerdict, riceVerdict] = blocked.report.items;
  assert.equal(foodVerdict.reason, 'OFF_SHELF');
  assert.equal(riceVerdict.reason, 'OK');
  assert.equal(riceVerdict.current.price, 39.9);
  // 回写后两件状态各自正确
  const view = cartValidationView(mixed);
  assert.deepEqual(view.items.map((i) => ({ sku: i.sku, state: i.state })), [
    { sku: FOOD_SKU, state: 'invalid' },
    { sku: RICE_SKU, state: 'valid' },
  ]);

  // 只有健康商品：下单成功，订单行用当前价格
  const healthy = createCart();
  healthy.add({ sku: RICE_SKU, price: 9.9, qty: 2 }); // 快照旧价
  const ok = await checkout(healthy, { lookup: (sku) => catalog.get(sku) });
  assert.equal(ok.ok, true);
  assert.equal(ok.order.lines[0].price, 39.9);
  assert.equal(ok.order.totalAmount, 79.8);
});
