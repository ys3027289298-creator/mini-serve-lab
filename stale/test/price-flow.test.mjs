
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPriceCache,
  createPriceReader,
  createPriceSystem,
  toPriceViewModel,
} from '../src/price.mjs';
import { headersFor } from '../src/stale.mjs';
import { HOUR_MS, MINUTE_MS } from '../src/price-tier.mjs';

// 可控时钟 + 可切换故障/价格的假价格服务。
function makeClock(start = 1_760_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; }, set: (v) => { t = v; } };
}

function makePriceService(initial = {}) {
  const calls = [];
  let state = { price: 99, currency: 'CNY', fail: false, error: new Error('price service 503'), ...initial };
  const fn = async (sku) => {
    calls.push({ sku, at: state._now?.() ?? null });
    if (state.fail) throw state.error;
    return { price: state.price, currency: state.currency };
  };
  fn.calls = calls;
  fn.setState = (patch) => { state = { ...state, ...patch }; };
  return fn;
}

test('缓存条目必须带 cachedAt 时间戳', () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  const entry = cache.set('sku-1', 99, { at: clock.now() });
  assert.equal(entry.price, 99);
  assert.equal(typeof entry.cachedAt, 'number');
  assert.equal(cache.ageMs('sku-1'), 0);
  clock.tick(120_000);
  assert.equal(cache.ageMs('sku-1'), 120_000);
  assert.equal(cache.get('missing'), null);
  assert.equal(cache.ageMs('missing'), null);
});

test('实时成功返回 fresh 且刷新缓存', async () => {
  const clock = makeClock();
  const svc = makePriceService({ price: 199 });
  const reader = createPriceReader({ fetchLivePrice: svc, now: clock.now });
  const res = await reader.getPrice('s1', 'digital');
  assert.equal(res.priceState, 'fresh');
  assert.equal(res.degraded, false);
  assert.equal(res.price, 199);
  assert.equal(res.ageMs, 0);
  assert.deepEqual(res.headers, {});
  assert.equal(reader.cache.get('s1').price, 199);
  assert.equal(svc.calls.length, 1);
});

test('降级响应显式带上它有多旧：ageMs/ageSeconds/asOf/cachedAt', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  // 上次成功取价是 59 分钟前，缓存里是大促活动价 99。
  cache.set('camp-1', 99, { at: clock.now() - 59 * MINUTE_MS });
  const svc = makePriceService({ fail: true });
  const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });

  const res = await reader.getPrice('camp-1', 'campaign');
  assert.equal(res.priceState, 'stale');
  assert.equal(res.degraded, true);
  assert.equal(res.stale, true);
  assert.equal(res.price, 99, '降级仍返回缓存值，保持可用');
  assert.equal(res.ageMs, 59 * MINUTE_MS);
  assert.equal(res.ageSeconds, 59 * 60);
  assert.ok(!Number.isNaN(Date.parse(res.asOf)));
  assert.ok(!Number.isNaN(Date.parse(res.cachedAt)));
  assert.equal(res.staleness.ageSeconds, 3540);
  // 服务端第二通道：Warning + Age 头与响应体年龄一致。
  assert.ok(res.headers.warning.includes('Response is stale'));
  assert.equal(res.headers.age, '3540');
  assert.deepEqual(res.headers, headersFor('stale', 3540));
});

test('事故时间线：活动商品缓存近一小时、服务仍故障 -> 显式陈旧但不被当作实时价', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  const promoEndAt = clock.now();
  cache.set('camp-1', 99, { at: promoEndAt }); // 大促结束时刻写入的活动价
  clock.tick(58 * MINUTE_MS + 47_000); // 故障持续近一小时
  const svc = makePriceService({ fail: true });
  const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });

  const res = await reader.getPrice('camp-1', 'campaign');
  assert.equal(res.priceState, 'stale');
  assert.ok(res.ageSeconds >= 3400 && res.ageSeconds <= 3600);
  assert.equal(res.tierId, 'hot');
  // 客户端契约字段齐备，任何消费方都不必读响应头就能识别。
  for (const field of ['priceState', 'degraded', 'ageSeconds', 'asOf', 'cachedAt', 'staleness']) {
    assert.ok(field in res, `缺少显式陈旧字段 ${field}`);
  }
});

test('秒杀品类不允许降级：一小时前的旧价不随响应发出', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  cache.set('flash-1', 19.9, { at: clock.now() - HOUR_MS }); // 一小时前的秒杀价
  const svc = makePriceService({ fail: true });
  const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });

  const res = await reader.getPrice('flash-1', 'flash-sale');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.reason, 'tier_disallows_degradation');
  assert.equal(res.price, null, '绝不能把旧秒杀价作为价格返回');
  assert.equal(res.tierId, 'flash');
  assert.equal(res.cacheAge.ageMs, HOUR_MS, '仍保留年龄诊断信息');
  assert.equal(res.headers.warning, undefined);
});

test('秒杀即使缓存只有几秒也不降级（策略是品类级禁止，不是年龄级）', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  cache.set('flash-2', 9.9, { at: clock.now() - 3000 });
  const reader = createPriceReader({ fetchLivePrice: makePriceService({ fail: true }), cache, now: clock.now });
  const res = await reader.getPrice('flash-2', 'flash-sale');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.price, null);
});

test('可降级品类缓存年龄超过档位上限 -> 不可用', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  // campaign 档 T=2h，maxStale=1h；缓存 61 分钟。
  cache.set('camp-2', 99, { at: clock.now() - (61 * MINUTE_MS) });
  const reader = createPriceReader({ fetchLivePrice: makePriceService({ fail: true }), cache, now: clock.now });
  const res = await reader.getPrice('camp-2', 'campaign');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.reason, 'stale_age_exceeds_tier_max');
  assert.equal(res.price, null);
});

test('价格服务故障且从无缓存 -> 不可用 no_cached_value', async () => {
  const reader = createPriceReader({ fetchLivePrice: makePriceService({ fail: true }) });
  const res = await reader.getPrice('new-sku', 'digital');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.reason, 'no_cached_value');
  assert.equal(res.price, null);
});

test('未登记品类 fail-closed，返回 unknown_category 而不是抛穿', async () => {
  const errors = [];
  const reader = createPriceReader({
    fetchLivePrice: makePriceService({ price: 10 }),
    onError: (e) => errors.push(e.stage),
  });
  const res = await reader.getPrice('x', 'mystery-category');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.reason, 'unknown_category');
  assert.equal(res.price, null);
  assert.deepEqual(errors, ['category-policy']);
});

test('实时价格非法（NaN/负数/字符串垃圾）按取价失败处理并走降级', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  cache.set('s', 50, { at: clock.now() - 1000 });
  const bad = makePriceService();
  bad.setState({ price: 'not-a-price' });
  const reader = createPriceReader({ fetchLivePrice: bad, cache, now: clock.now });
  const res = await reader.getPrice('s', 'books');
  assert.equal(res.priceState, 'stale');
  assert.equal(res.price, 50);
});

test('价格服务恢复后下一次读取立即拿到 fresh 新价并覆盖旧缓存', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  cache.set('camp-1', 99, { at: clock.now() - HOUR_MS });
  const svc = makePriceService({ fail: true });
  const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });
  const stale = await reader.getPrice('camp-1', 'campaign');
  assert.equal(stale.priceState, 'stale');

  svc.setState({ fail: false, price: 199 }); // 大促结束，恢复日常价
  clock.tick(1000);
  const fresh = await reader.getPrice('camp-1', 'campaign');
  assert.equal(fresh.priceState, 'fresh');
  assert.equal(fresh.price, 199);
  assert.equal(cache.get('camp-1').price, 199);
});

test('createPriceSystem 装配出的各部件共享缓存', async () => {
  const sys = createPriceSystem({ fetchLivePrice: makePriceService({ price: 88 }) });
  const vm = await sys.confirmer.confirm('k', 'books');
  assert.equal(vm.purchasable, true);
  assert.equal(sys.cache.get('k').price, 88);
  assert.equal(sys.confirmer.inflightSize, 0);
});

test('畸形实时价（空串等）按取价失败降级，且不会用 0 覆盖缓存', async () => {
  const clock = makeClock();
  const cache = createPriceCache({ now: clock.now });
  cache.set('s', 50, { at: clock.now() - 1000 });
  const reader = createPriceReader({ fetchLivePrice: async () => ({ price: '' }), cache, now: clock.now });
  const res = await reader.getPrice('s', 'books');
  assert.equal(res.priceState, 'stale');
  assert.equal(res.price, 50);
  assert.equal(cache.get('s').price, 50);
});

test('合法的数字 0（赠品）是有效实时价，不被严格解析误杀', async () => {
  const reader = createPriceReader({ fetchLivePrice: async () => ({ price: 0 }) });
  const res = await reader.getPrice('free', 'books');
  assert.equal(res.priceState, 'fresh');
  assert.equal(res.price, 0);
  assert.equal(toPriceViewModel(res).purchasable, true);
});

test('年龄裁决用故障返回后的时钟：慢失败跨过 maxStale 边界必须拒绝', async () => {
  const clock = makeClock(1_760_000_000_000);
  const cache = createPriceCache({ now: clock.now });
  // campaign 档 maxStale=1h；缓存年龄 58m20s，失败调用期间时钟再走 2 分钟 -> 真龄 60m20s 超限。
  cache.set('camp-slow', 99, { at: clock.now() - (58 * MINUTE_MS + 20_000) });
  const svc = async () => { clock.tick(2 * MINUTE_MS); throw new Error('slow failure'); };
  const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });
  const res = await reader.getPrice('camp-slow', 'campaign');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.reason, 'stale_age_exceeds_tier_max');
  assert.equal(res.ageMs, HOUR_MS + 20_000);
});

test('慢失败但未跨边界：年龄按裁决时刻如实上报', async () => {
  const clock = makeClock(1_760_000_000_000);
  const cache = createPriceCache({ now: clock.now });
  cache.set('camp-fast', 99, { at: clock.now() - (58 * MINUTE_MS + 20_000) });
  const svc = async () => { clock.tick(10_000); throw new Error('slow failure'); };
  const reader = createPriceReader({ fetchLivePrice: svc, cache, now: clock.now });
  const res = await reader.getPrice('camp-fast', 'campaign');
  assert.equal(res.priceState, 'stale');
  assert.equal(res.ageMs, 58 * MINUTE_MS + 30_000);
});

test('原型链品类键在读取路径上 fail-closed 为 unknown_category', async () => {
  const reader = createPriceReader({ fetchLivePrice: makePriceService({ price: 10 }) });
  const res = await reader.getPrice('s', '__proto__');
  assert.equal(res.priceState, 'unavailable');
  assert.equal(res.reason, 'unknown_category');
  assert.equal(res.price, null);
});
