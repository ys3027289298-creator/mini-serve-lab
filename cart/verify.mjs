// 临期食品下架事故修复：硬断言验证脚本（不依赖测试框架）。
// 运行：node cart/verify.mjs   （仓库根或 cart 目录均可）
// 全部检查通过 -> 写 cart/verification-results.json 并以 0 退出；任一失败 -> 退出码 1。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

import { createCache } from '../cache/src/cache.mjs';
import {
  createValidatedCache,
  refreshIntervalForWindow,
  propagationDelayBound,
} from '../revalidate/src/validated-cache.mjs';
import { createProductCatalog } from './src/catalog.mjs';
import { createCart } from './src/cart.mjs';
import {
  validateCart,
  checkout,
  placeOrder,
  cartValidationView,
  aggregateInvalid,
  CartCheckoutBlockedError,
} from './src/checkout.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const WINDOW_MS = 60_000; // 业务可接受陈旧窗口：1 分钟
const INCIDENT_ORDERS = 423; // 题面"四百多单"
const FOOD = 'food-near-expiry-batch-20261201';
const RICE = 'rice-5kg';

const checks = [];
const metrics = {};

function makeClock(start = 1_765_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function buildCatalog() {
  return createProductCatalog([
    { sku: FOOD, name: '临期酸奶（批次B20261201）', status: 'on_sale', price: 12.9 },
    { sku: RICE, name: '五常大米 5kg', status: 'on_sale', price: 39.9 },
  ]);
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

async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail ?? null });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'object' ? JSON.stringify(detail) : detail}` : ''}`);
  } catch (err) {
    checks.push({ name, ok: false, error: err.message });
    console.error(`  ✗ ${name}\n    ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
}

function naiveCheckout(cart, placed) {
  const order = {
    id: `OLD-${placed.length + 1}`,
    lines: cart.lines().map((l) => ({ sku: l.sku, qty: l.qty, status: l.snapshot.status })),
  };
  placed.push(order);
}

async function main() {
  console.log('临期食品下架事故修复验证（缓存重验证 + 结算前重校验 + 结果回写）');

  // 1. 基线复现：只靠 6 小时 TTL，下架后窗口内详情缓存照常返回在售
  await check('基线：6 小时 TTL 窗口内下架对详情页不可见', () => {
    const cl = makeClock();
    const catalog = buildCatalog();
    const cache = createCache({ ttlMs: SIX_HOURS_MS, now: cl.now });
    let loads = 0;
    const loader = async () => { loads += 1; return catalog.get(FOOD); };
    return (async () => {
      assert.equal((await cache.get(FOOD, loader)).status, 'on_sale');
      catalog.delist(FOOD, { reason: 'near_expiry_recall', at: cl.now() });
      cl.tick(2 * 3600_000);
      assert.equal((await cache.get(FOOD, loader)).status, 'on_sale');
      assert.equal(loads, 1);
      cl.tick(SIX_HOURS_MS - 2 * 3600_000); // 到 6h 边界
      assert.equal((await cache.get(FOOD, loader)).status, 'off_shelf');
      metrics.ttlWindowMs = SIX_HOURS_MS;
      return { ttlHours: 6, loadsWithinWindow: 1 };
    })();
  });

  // 2. 反例量化：信任加购快照的旧结算 -> 423 单全部漏出
  await check('反例：旧链路（快照结算）在窗口内卖出 423 单', () => {
    const placed = [];
    for (let i = 0; i < INCIDENT_ORDERS; i += 1) {
      const cart = createCart();
      cart.add({ sku: FOOD, name: '临期酸奶', price: 12.9, status: 'on_sale' });
      naiveCheckout(cart, placed);
    }
    assert.equal(placed.length, INCIDENT_ORDERS);
    assert.ok(placed.every((o) => o.lines[0].status === 'on_sale'));
    metrics.naiveOrdersLeaked = placed.length;
    return { naiveOrders: placed.length };
  });

  // 3. 修复 A：每次命中前重验证，下架下一次读取即生效
  await check('修复A：每次命中重验证，下架立即反映到详情读取', async () => {
    const cl = makeClock();
    const catalog = buildCatalog();
    const cache = createValidatedCache({ now: cl.now, validatorIntervalMs: 0, fetchValidator: validatorFor(catalog) });
    let loads = 0;
    const loader = async (sku) => { loads += 1; return catalog.get(sku); };
    assert.equal((await cache.get(FOOD, loader)).status, 'on_sale');
    catalog.delist(FOOD, { reason: 'near_expiry_recall', at: cl.now() });
    assert.equal((await cache.get(FOOD, loader)).status, 'off_shelf');
    assert.equal(cache.stats().invalidDetected, 1);
    assert.equal(loads, 2);
    return { invalidDetected: cache.stats().invalidDetected, loaderCalls: loads };
  });

  // 4. 公式：T_refresh = W；D_propagate <= T_refresh
  await check('公式：传播延迟上界 = 校验器刷新间隔 = 可接受陈旧窗口', () => {
    const T = refreshIntervalForWindow(WINDOW_MS);
    assert.equal(T, WINDOW_MS);
    assert.equal(propagationDelayBound(T), T);
    assert.equal(SIX_HOURS_MS / T, 360);
    metrics.refreshIntervalMs = T;
    metrics.stalenessWindowMs = WINDOW_MS;
    return { W: WINDOW_MS, T_refresh: T, delayBound: propagationDelayBound(T), windowShrinkFactor: SIX_HOURS_MS / T };
  });

  // 5. 修复 B：间隔模式时钟边界行为
  await check('修复B：间隔模式下 W 内有界陈旧、到点刷新发现下架', async () => {
    const cl = makeClock();
    const catalog = buildCatalog();
    let fetches = 0;
    const cache = createValidatedCache({
      now: cl.now,
      ttlMs: SIX_HOURS_MS,
      validatorIntervalMs: WINDOW_MS,
      fetchValidator: async (sku) => { fetches += 1; return validatorFor(catalog)(sku); },
    });
    let loads = 0;
    const loader = async (sku) => { loads += 1; return catalog.get(sku); };
    await cache.get(FOOD, loader);
    catalog.delist(FOOD, { reason: 'near_expiry_recall', at: cl.now() });
    cl.tick(WINDOW_MS - 1);
    assert.equal((await cache.get(FOOD, loader)).status, 'on_sale');
    assert.equal(fetches, 1);
    cl.tick(1);
    assert.equal((await cache.get(FOOD, loader)).status, 'off_shelf');
    assert.equal(fetches, 2);
    assert.equal(loads, 2);
    return { staleServedAtWMinus1: true, detectedAtBoundMs: WINDOW_MS };
  });

  // 6. 逐件校验报告契约
  await check('逐件校验：失效件给原因码/文案/细节，健康件给当前数据', () => {
    const catalog = buildCatalog();
    catalog.delist(FOOD, { reason: 'near_expiry_recall' });
    const cart = createCart();
    cart.add({ sku: FOOD, name: '临期酸奶（批次B20261201）' });
    cart.add({ sku: RICE, name: '五常大米 5kg' });
    const report = validateCart(cart, { lookup: (sku) => catalog.get(sku) });
    assert.equal(report.allValid, false);
    assert.equal(report.invalidCount, 1);
    const [food, rice] = report.items;
    assert.equal(food.reason, 'OFF_SHELF');
    assert.match(food.message, /下架召回/);
    assert.equal(food.detail.offShelfReason, 'near_expiry_recall');
    assert.equal(rice.reason, 'OK');
    assert.equal(rice.current.price, 39.9);
    return { invalid: food.sku, reason: food.reason, message: food.message };
  });

  // 7. 回写契约
  await check('回写：checkout 后购物车视图可读出哪件失效、为什么', async () => {
    const catalog = buildCatalog();
    catalog.delist(FOOD, { reason: 'near_expiry_recall' });
    const cart = createCart();
    cart.add({ sku: FOOD, name: '临期酸奶（批次B20261201）' });
    const result = await checkout(cart, { lookup: (sku) => catalog.get(sku) });
    assert.equal(result.ok, false);
    const view = cartValidationView(cart);
    assert.equal(view.invalidItems.length, 1);
    assert.equal(view.invalidItems[0].sku, FOOD);
    assert.equal(view.invalidItems[0].reason, 'OFF_SHELF');
    assert.ok(view.invalidItems[0].message.includes('下架'));
    return view.invalidItems[0];
  });

  // 8. 规模拦截：423 车全部 blocked、0 订单、聚合退款清单 423 次
  await check('规模验证：423 个购物车全部拦截、0 订单、回写与聚合清单完整', async () => {
    const cl = makeClock();
    const catalog = buildCatalog();
    const detailCache = createValidatedCache({
      now: cl.now,
      ttlMs: SIX_HOURS_MS,
      validatorIntervalMs: WINDOW_MS,
      fetchValidator: validatorFor(catalog),
    });
    const loadDetail = async (sku) => catalog.get(sku);
    await detailCache.get(FOOD, loadDetail);
    catalog.delist(FOOD, { reason: 'near_expiry_recall', at: cl.now() });
    cl.tick(WINDOW_MS - 1); // 突发期间详情层仍可能有界陈旧，结算闸门独立生效

    const reports = [];
    const orders = [];
    for (let i = 0; i < INCIDENT_ORDERS; i += 1) {
      const detail = await detailCache.get(FOOD, loadDetail);
      const cart = createCart({ now: cl.now });
      cart.add({ sku: FOOD, name: detail.name, price: detail.price, status: detail.status });
      const result = await checkout(cart, {
        now: cl.now,
        lookup: (sku) => catalog.get(sku),
        createOrder: async (order) => { orders.push(order); return { id: `FIXED-${orders.length}` }; },
      });
      assert.equal(result.ok, false);
      assert.equal(result.order, null);
      assert.equal(result.report.items[0].reason, 'OFF_SHELF');
      assert.equal(cartValidationView(cart).invalidItems[0].sku, FOOD);
      reports.push(result.report);
    }
    assert.equal(orders.length, 0);
    const remediation = aggregateInvalid(reports);
    assert.equal(remediation.length, 1);
    assert.equal(remediation[0].occurrences, INCIDENT_ORDERS);
    metrics.blockedCarts = INCIDENT_ORDERS;
    metrics.fixedOrdersCreated = orders.length;
    metrics.remediation = remediation;
    return { blockedCarts: INCIDENT_ORDERS, ordersCreated: 0, remediation };
  });

  // 9. 纵深防御：陈旧基线缓存渲染 + 加购，结算实时拦截
  await check('纵深防御：6h 陈旧基线缓存下加购，结算仍按数据库当前状态拦截', async () => {
    const cl = makeClock();
    const catalog = buildCatalog();
    const staleCache = createCache({ ttlMs: SIX_HOURS_MS, now: cl.now });
    const detail = await staleCache.get(FOOD, async () => catalog.get(FOOD));
    assert.equal(detail.status, 'on_sale');
    catalog.delist(FOOD, { reason: 'near_expiry_recall', at: cl.now() });
    cl.tick(3 * 3600_000);
    const staleDetail = await staleCache.get(FOOD, async () => catalog.get(FOOD));
    assert.equal(staleDetail.status, 'on_sale');
    const cart = createCart({ now: cl.now });
    cart.add({ sku: FOOD, name: staleDetail.name, price: staleDetail.price, status: staleDetail.status });
    const result = await checkout(cart, { lookup: (sku) => catalog.get(sku) });
    assert.equal(result.ok, false);
    assert.equal(result.report.items[0].reason, 'OFF_SHELF');
    return { cacheStillStaleAtHour: 3, checkoutBlocked: true };
  });

  // 10. 混合车/健康车/异常入口
  await check('混合车与健康车：只拦失效件；健康车按当前价下单；异常入口带报告', async () => {
    const catalog = buildCatalog();
    catalog.delist(FOOD, { reason: 'near_expiry_recall' });

    const mixed = createCart();
    mixed.add({ sku: FOOD, name: '临期酸奶' });
    mixed.add({ sku: RICE, name: '五常大米 5kg' });
    const mixedResult = await checkout(mixed, { lookup: (sku) => catalog.get(sku) });
    assert.equal(mixedResult.ok, false);
    assert.equal(mixedResult.report.validCount, 1);

    const healthy = createCart();
    healthy.add({ sku: RICE, price: 9.9, qty: 2 }); // 加购快照旧价
    const ok = await checkout(healthy, { lookup: (sku) => catalog.get(sku) });
    assert.equal(ok.ok, true);
    assert.equal(ok.order.lines[0].price, 39.9);
    assert.equal(ok.order.totalAmount, 79.8);

    const blockedCart = createCart();
    blockedCart.add({ sku: FOOD });
    await assert.rejects(
      () => placeOrder(blockedCart, { lookup: (sku) => catalog.get(sku) }),
      (err) => err instanceof CartCheckoutBlockedError && err.report.invalidCount === 1,
    );
    return { healthyOrderTotal: ok.order.totalAmount, throwableGate: true };
  });

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const report = {
    generatedAt: new Date().toISOString(),
    module: 'cart',
    scenario: 'delisted near-expiry food still orderable via 6h cache + stale cart snapshot',
    totalChecks: checks.length,
    passed,
    failed,
    metrics,
    checks,
  };
  writeFileSync(join(HERE, 'verification-results.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n验证结果：${passed}/${checks.length} 通过；结构化结果已写入 cart/verification-results.json`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('verify 运行失败：', err);
  process.exit(1);
});
