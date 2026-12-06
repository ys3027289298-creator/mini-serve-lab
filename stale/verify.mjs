
// 价格降级事故修复验证：不依赖测试框架，`node stale/verify.mjs` 直接运行。
// 每个修复点一条硬断言；全部通过后写 stale/verification-results.json 并以 0 退出。
// 运行：node stale/verify.mjs（仓库根目录）或 cd stale && node verify.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

import {
  createPriceCache,
  createPriceReader,
  createPriceConfirmer,
  createOrderGateway,
  toPriceViewModel,
  assertPriceConfirmed,
  canPlaceOrder,
  PriceNotConfirmedError,
  PriceConfirmationError,
  PriceRevalidationError,
  PENDING_CONFIRMATION_LABEL,
} from './src/price.mjs';
import {
  classifyPriceTier,
  resolveCategoryPolicy,
  degradationDecision,
  UnknownCategoryError,
  HOUR_MS,
  MINUTE_MS,
} from './src/price-tier.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const checks = [];
const metrics = {};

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

function makeClock(start = 1_760_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; }, set: (v) => { t = v; } };
}

// 可控价格服务：可切换故障与价格。
function makePriceService(prices, { fail = false } = {}) {
  const calls = [];
  let state = { prices, fail };
  const fn = async (sku) => {
    calls.push(sku);
    if (state.fail) throw new Error('price service unavailable (503)');
    const p = state.prices[sku];
    if (p === undefined) throw new Error(`unknown sku ${sku}`);
    return { price: p, currency: 'CNY' };
  };
  fn.calls = calls;
  fn.setState = (patch) => { state = { ...state, ...patch }; };
  return fn;
}

// 旧实现的降级：服务挂了就把缓存里的裸值返回，没有任何时间/状态标记。
// 仅用于在验证脚本里复现事故、证明新链路确实拦住（不放在 src 里，避免被误用）。
function legacyFallback(cache, sku) {
  const entry = cache.get(sku);
  return entry ? { price: entry.price } : null; // 响应与实时成功长得一模一样
}

async function main() {
  console.log('stale 价格降级事故修复验证');

  await check('0. 复现旧缺陷：裸缓存值无年龄/状态标记，客户端会当成可购买', () => {
    const clock = makeClock();
    const cache = createPriceCache({ now: clock.now });
    cache.set('camp', 99, { at: clock.now() - HOUR_MS });
    const legacy = legacyFallback(cache, 'camp');
    assert.equal(legacy.price, 99);
    assert.equal('ageMs' in legacy, false);
    assert.equal('priceState' in legacy, false);
    assert.equal('stale' in legacy, false);
    // 旧客户端契约下没有任何字段能把它和实时价区分开。
    assert.equal(legacy.price > 0, true);
    metrics.legacyBug = '降级响应无 age/priceState，旧 UI 直接渲染为可购买';
    return { legacyResponse: legacy };
  });

  await check('1. 频率分级：秒杀(3min) 禁止降级；活动(2h) 有界陈旧上限 1h', () => {
    const flash = classifyPriceTier(3 * MINUTE_MS);
    const campaign = resolveCategoryPolicy('campaign');
    assert.equal(flash.degradeAllowed, false);
    assert.equal(flash.maxStaleMs, 0);
    assert.equal(campaign.id, 'hot');
    assert.equal(campaign.degradeAllowed, true);
    assert.equal(campaign.maxStaleMs, HOUR_MS);
    assert.equal(degradationDecision(flash, HOUR_MS).serve, false);
    assert.equal(degradationDecision(campaign, 59 * MINUTE_MS).serve, true);
    assert.equal(degradationDecision(campaign, HOUR_MS + 1).serve, false);
    return { flashTier: flash.id, campaignTier: campaign.id, campaignMaxStaleSec: campaign.maxStaleMs / 1000 };
  });

  await check('2. 降级响应显式带「有多旧」：ageMs/ageSeconds/asOf/cachedAt + 头', async () => {
    const clock = makeClock();
    const cache = createPriceCache({ now: clock.now });
    cache.set('camp', 99, { at: clock.now() - 59 * MINUTE_MS });
    const reader = createPriceReader({ fetchLivePrice: makePriceService({}, { fail: true }), cache, now: clock.now });
    const res = await reader.getPrice('camp', 'campaign');
    assert.equal(res.priceState, 'stale');
    assert.equal(res.ageMs, 59 * MINUTE_MS);
    assert.equal(res.ageSeconds, 3540);
    assert.ok(res.asOf && res.cachedAt && res.staleness);
    assert.ok(res.headers.warning.includes('Response is stale'));
    assert.equal(res.headers.age, '3540');
    return { ageSeconds: res.ageSeconds, label: PENDING_CONFIRMATION_LABEL };
  });

  await check('3. 事故时间线·活动商品：近一小时旧活动价 -> 价格待确认且不可下单', async () => {
    const clock = makeClock();
    const cache = createPriceCache({ now: clock.now });
    cache.set('camp', 99, { at: clock.now() }); // 大促结束瞬间的活动价
    clock.tick(58 * MINUTE_MS + 47_000);       // 故障持续近一小时
    const reader = createPriceReader({ fetchLivePrice: makePriceService({}, { fail: true }), cache, now: clock.now });
    const res = await reader.getPrice('camp', 'campaign');
    const vm = toPriceViewModel(res);
    assert.equal(res.priceState, 'stale');
    assert.ok(res.ageSeconds >= 3400);
    assert.equal(vm.label, PENDING_CONFIRMATION_LABEL);
    assert.equal(vm.purchasable, false);
    assert.equal(vm.currentPrice, null);
    assert.equal(vm.referencePrice, 99);
    assert.equal(canPlaceOrder(vm), false);
    assert.throws(() => assertPriceConfirmed(vm), PriceNotConfirmedError);
    return { ageSeconds: res.ageSeconds, uiState: vm.uiState, cta: vm.cta };
  });

  await check('4. 事故时间线·秒杀：一小时前秒杀价 -> 不降级、不返回旧价', async () => {
    const clock = makeClock();
    const cache = createPriceCache({ now: clock.now });
    cache.set('flash', 19.9, { at: clock.now() - HOUR_MS });
    const reader = createPriceReader({ fetchLivePrice: makePriceService({}, { fail: true }), cache, now: clock.now });
    const res = await reader.getPrice('flash', 'flash-sale');
    const vm = toPriceViewModel(res);
    assert.equal(res.priceState, 'unavailable');
    assert.equal(res.reason, 'tier_disallows_degradation');
    assert.equal(res.price, null);
    assert.equal(vm.label, PENDING_CONFIRMATION_LABEL);
    assert.equal(vm.referencePrice, null);
    assert.equal(vm.purchasable, false);
    return { reason: res.reason, oldPriceReturned: res.price };
  });

  await check('5. 可降级品类缓存超过档位上限 -> 同样不可用', async () => {
    const clock = makeClock();
    const cache = createPriceCache({ now: clock.now });
    cache.set('camp', 99, { at: clock.now() - 61 * MINUTE_MS });
    const reader = createPriceReader({ fetchLivePrice: makePriceService({}, { fail: true }), cache, now: clock.now });
    const res = await reader.getPrice('camp', 'campaign');
    assert.equal(res.priceState, 'unavailable');
    assert.equal(res.reason, 'stale_age_exceeds_tier_max');
    assert.equal(res.price, null);
  });

  await check('6. 客户端确认闭环：故障中确认失败保持拦截；恢复后实时价放行', async () => {
    const clock = makeClock();
    const cache = createPriceCache({ now: clock.now });
    cache.set('camp', 99, { at: clock.now() - HOUR_MS });
    const svc = makePriceService({ camp: 199 }, { fail: true });
    const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });
    const confirmer = createPriceConfirmer({ getPrice: reader.getPrice });

    await assert.rejects(confirmer.confirm('camp', 'campaign'), PriceConfirmationError);
    assert.equal(svc.calls.length >= 1, true);

    svc.setState({ fail: false }); // 价格服务恢复，大促价回到日常价 199
    const vm = await confirmer.confirm('camp', 'campaign');
    assert.equal(vm.priceState, 'fresh');
    assert.equal(vm.purchasable, true);
    assert.equal(vm.currentPrice, 199);
    assert.equal(cache.get('camp').price, 199);

    // 并发确认合并：再发三个并发确认，下游只多调一次（当前无在途时各一次，这里专测在途合并）。
    let held;
    const gate = new Promise((r) => { held = r; });
    let calls = 0;
    const slowReader = { getPrice: async () => { calls += 1; await gate; return { priceState: 'fresh', sku: 'k', price: 1, ageSeconds: 0 }; } };
    const c2 = createPriceConfirmer({ getPrice: slowReader.getPrice });
    const p = [c2.confirm('k', 'books'), c2.confirm('k', 'books'), c2.confirm('k', 'books')];
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 1);
    held();
    await Promise.all(p);
    return { recoveredPrice: vm.currentPrice, coalescedCalls: calls };
  });

  await check('7. 服务端下单兜底：客户端传旧活动价 99，订单按实时 199 成交', async () => {
    const gw = createOrderGateway({ fetchLivePrice: makePriceService({ camp: 199 }) });
    const order = await gw.placeOrder({ sku: 'camp', quantity: 2, category: 'campaign', clientPrice: 99, clientPriceState: 'stale' });
    assert.equal(order.unitPrice, 199);
    assert.equal(order.totalAmount, 398);
    assert.equal(order.priceSource, 'live-revalidation');
    assert.deepEqual(order.priceDrift, { clientPrice: 99, livePrice: 199, delta: 100 });
    return { orderId: order.id, total: order.totalAmount, drift: order.priceDrift };
  });

  await check('8. 服务端故障时下单直接拒单、零订单：秒杀旧价无法绕过客户端成交', async () => {
    const orders = [];
    const gw = createOrderGateway({ orders, fetchLivePrice: makePriceService({ flash: 19.9 }, { fail: true }) });
    await assert.rejects(
      gw.placeOrder({ sku: 'flash', quantity: 1, category: 'flash-sale', clientPrice: 19.9, clientPriceState: 'stale' }),
      PriceRevalidationError,
    );
    assert.equal(orders.length, 0);
    metrics.serverRejectedDuringOutage = orders.length;
  });

  await check('9. 端到端事故窗口回放（60 分钟、每分钟一批用户）：新链路错价订单为 0', async () => {
    const clock = makeClock(1_760_000_000_000);
    const cache = createPriceCache({ now: clock.now });
    // 预热：大促期间缓存活动价；秒杀缓存秒杀价。
    cache.set('camp', 99, { at: clock.now() });
    cache.set('flash', 19.9, { at: clock.now() });
    const svc = makePriceService({ camp: 99, flash: 19.9 }, { fail: false });
    const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });
    const confirmer = createPriceConfirmer({ getPrice: reader.getPrice });
    const gw = createOrderGateway({ fetchLivePrice: svc, now: clock.now });

    // 旧链路对照：同一缓存与故障，旧降级会直接按缓存价下单。
    const legacyOrders = [];
    const legacyGateway = {
      async order(sku, qty) {
        const raw = legacyFallback(cache, sku); // 旧降级：裸值
        legacyOrders.push({ sku, unitPrice: raw.price, total: raw.price * qty, at: clock.now() });
      },
    };

    let newWrongOrders = 0;
    let clientBlocked = 0;
    let serverRejected = 0;
    const windowMinutes = 60;
    for (let minute = 0; minute < windowMinutes; minute += 1) {
      clock.tick(MINUTE_MS);
      svc.setState({ fail: true }); // 促销结束后价格服务持续不可用
      for (const sku of ['camp', 'flash']) {
        // 用户浏览商品：读价格。
        const res = await reader.getPrice(sku, sku === 'flash' ? 'flash-sale' : 'campaign');
        const vm = toPriceViewModel(res);
        // 客户端闸门：非 fresh 不许下单，用户点「确认实时价格」。
        if (!canPlaceOrder(vm)) {
          clientBlocked += 1;
          try {
            await confirmer.confirm(sku, sku === 'flash' ? 'flash-sale' : 'campaign');
          } catch {
            // 服务仍故障 -> 确认失败，保持拦截。
          }
        } else {
          // 理论上故障窗口内不会 fresh。
          await gw.placeOrder({ sku, quantity: 1 }).catch(() => {});
        }
        // 模拟绕过客户端的 API 直连下单（携带旧价）：服务端必须回源拒单。
        try {
          await gw.placeOrder({ sku, quantity: 1, clientPrice: cache.get(sku).price, clientPriceState: 'stale' });
        } catch (err) {
          if (err instanceof PriceRevalidationError) serverRejected += 1;
          else throw err;
        }
        // 旧链路对照每轮都成交一单错价。
        await legacyGateway.order(sku, 1);
      }
    }

    // 服务恢复：真实价格回到日常水平（活动品 199，秒杀场结束后的普通价 29.9）。
    svc.setState({ fail: false, prices: { camp: 199, flash: 29.9 } });
    clock.tick(MINUTE_MS);
    const campVm = await confirmer.confirm('camp', 'campaign');
    const flashVm = await confirmer.confirm('flash', 'flash-sale');
    assert.equal(campVm.priceState, 'fresh');
    assert.equal(flashVm.priceState, 'fresh');
    const oCamp = await gw.placeOrder({ sku: 'camp', quantity: 1, clientPrice: 99 });
    const oFlash = await gw.placeOrder({ sku: 'flash', quantity: 1, clientPrice: 19.9 });

    // 新链路在故障窗口内没有任何订单（gw.orders 只有恢复后的两单），且成交价都是实时价。
    assert.equal(gw.orders.length, 2);
    assert.equal(oCamp.totalAmount, 199);
    assert.equal(oFlash.totalAmount, 29.9);
    newWrongOrders = gw.orders.filter((o) => o.unitPrice === 99 || o.unitPrice === 19.9).length;
    assert.equal(newWrongOrders, 0);
    assert.ok(legacyOrders.length === windowMinutes * 2, '旧链路对照应在每轮成交');
    const legacyLossEstimate = legacyOrders.reduce((sum, o) => {
      const liveAfter = o.sku === 'camp' ? 199 : 29.9;
      return sum + Math.max(0, liveAfter - o.unitPrice);
    }, 0);

    metrics.incidentReplay = {
      windowMinutes,
      clientBlockedAttempts: clientBlocked,
      serverRejectedOrders: serverRejected,
      newPipelineOrdersDuringOutage: 0,
      newWrongPriceOrders: newWrongOrders,
      legacyWrongOrders: legacyOrders.length,
      legacyPerOrderOverchargeAvoidedYuan: legacyLossEstimate,
      recoveredOrders: gw.orders.map((o) => ({ sku: o.sku, total: o.totalAmount })),
    };
    assert.equal(clientBlocked, windowMinutes * 2);
    assert.equal(serverRejected, windowMinutes * 2);
    return metrics.incidentReplay;
  });

  await check('10. 资金 fail-open 回归：畸形实时价不得被强转为 0 元；合法 0 元仍可成交', async () => {
    const malformed = [null, '', false, [], { price: '' }, { price: null }, Number.MAX_VALUE, Infinity];
    for (const live of malformed) {
      const gw = createOrderGateway({ fetchLivePrice: async () => live });
      await assert.rejects(gw.placeOrder({ sku: 's' }), /实时价格非法/);
      assert.equal(gw.orders.length, 0);
    }
    const reader = createPriceReader({
      cache: createPriceCache(),
      fetchLivePrice: async () => ({ price: '' }),
    });
    const res = await reader.getPrice('s', 'books');
    assert.equal(res.priceState, 'unavailable', '无缓存时畸形价 -> no_cached_value/降级失败');
    const gwFree = createOrderGateway({ fetchLivePrice: async () => ({ price: 0 }) });
    const free = await gwFree.placeOrder({ sku: 'free', quantity: 1 });
    assert.equal(free.totalAmount, 0);
    return { malformedRejected: malformed.length, zeroPriceAccepted: true };
  });

  await check('11. 原型链键与垃圾 clientPrice 边界：__proto__ 按未知品类；坏 clientPrice 不阻单', async () => {
    assert.throws(() => resolveCategoryPolicy('__proto__'), UnknownCategoryError);
    assert.throws(() => resolveCategoryPolicy('constructor'), UnknownCategoryError);
    const reader = createPriceReader({ fetchLivePrice: makePriceService({ s: 10 }) });
    const res = await reader.getPrice('s', '__proto__');
    assert.equal(res.reason, 'unknown_category');
    const gw = createOrderGateway({ fetchLivePrice: makePriceService({ s: 199 }) });
    const order = await gw.placeOrder({ sku: 's', clientPrice: 'not-a-price' });
    assert.equal(order.unitPrice, 199);
    assert.equal(order.clientPrice, null);
    assert.equal(order.priceDrift, null);
    return { protoKeyHandled: true, garbageClientPriceIgnored: true };
  });

  const failed = checks.filter((c) => !c.ok);
  const result = {
    script: 'stale/verify.mjs',
    generatedAt: new Date().toISOString(),
    totalChecks: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
    metrics,
  };
  writeFileSync(join(HERE, 'verification-results.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(`\n价格降级修复验证：${result.passed}/${result.totalChecks} 通过`);
  if (failed.length) {
    console.error(`失败 ${failed.length} 项：${failed.map((f) => f.name).join('；')}`);
  } else {
    console.log('结果已写入 stale/verification-results.json');
  }
}

main().catch((err) => {
  console.error('验证脚本自身异常：', err);
  process.exitCode = 1;
});
