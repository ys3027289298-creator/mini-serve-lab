
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  refreshIntervalForWindow,
  propagationDelayBound,
  validatorSnapshotFresh,
  createValidatorRefresher,
  decideValidator,
  createValidatedCache,
} from '../src/validated-cache.mjs';

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function mutableDb(initial) {
  return { db: { ...initial }, reads: 0 };
}

// ---- 公式：间隔由可接受陈旧窗口定出，传播延迟上界 = 间隔 ----

test('刷新间隔等于可接受陈旧窗口', () => {
  assert.equal(refreshIntervalForWindow(60_000), 60_000);
  assert.equal(refreshIntervalForWindow(1), 1);
});
test('窗口非法时抛错', () => {
  for (const bad of [0, -1, NaN, Infinity, '60000', null, undefined]) {
    assert.throws(() => refreshIntervalForWindow(bad));
  }
});
test('传播延迟上界就是刷新间隔', () => {
  assert.equal(propagationDelayBound(60_000), 60_000);
  assert.equal(propagationDelayBound(0), 0);
});
test('刷新间隔非法时抛错', () => {
  assert.throws(() => propagationDelayBound(-1));
  assert.throws(() => propagationDelayBound(NaN));
});
test('快照新鲜度：间隔内新鲜，到点不新鲜，interval=0 永不复用', () => {
  const now = 10_000;
  assert.equal(validatorSnapshotFresh({ fetchedAt: 9_001, now, intervalMs: 1000 }), true);
  assert.equal(validatorSnapshotFresh({ fetchedAt: 9_000, now, intervalMs: 1000 }), false);
  assert.equal(validatorSnapshotFresh({ fetchedAt: 9_999, now, intervalMs: 0 }), false);
  assert.equal(validatorSnapshotFresh({ fetchedAt: undefined, now, intervalMs: 1000 }), false);
});

// ---- 校验器刷新器 ----

test('interval=0：每次确认都回源（准，但每次都要查）', async () => {
  let calls = 0;
  const r = createValidatorRefresher({
    intervalMs: 0,
    fetch: async () => { calls += 1; return { valid: true, version: 1 }; },
  });
  await r.check('k');
  await r.check('k');
  const s = r.stats();
  assert.equal(calls, 2);
  assert.equal(s.confirmations, 2);
  assert.equal(s.sourceFetches, 2);
  assert.equal(s.localReuses, 0);
});

test('间隔内复用快照，到点才重新回源', async () => {
  const cl = makeClock();
  let calls = 0;
  const r = createValidatorRefresher({
    intervalMs: 1000,
    now: cl.now,
    fetch: async () => { calls += 1; return { valid: true, version: 1 }; },
  });
  await r.check('k');
  cl.tick(999);
  const again = await r.check('k');
  assert.equal(again.version, 1);
  assert.equal(calls, 1);
  cl.tick(1); // 恰好到间隔边界
  await r.check('k');
  assert.equal(calls, 2);
  assert.equal(r.stats().localReuses, 1);
});

test('force 强制刷新并 forget 后重新回源', async () => {
  let calls = 0;
  const r = createValidatorRefresher({
    intervalMs: 10_000,
    fetch: async () => { calls += 1; return { valid: true }; },
  });
  await r.check('k');
  await r.check('k', { force: true });
  assert.equal(calls, 2);
  r.forget('k');
  await r.check('k');
  assert.equal(calls, 3);
});

test('缺少 fetch 或间隔非法直接抛错', () => {
  assert.throws(() => createValidatorRefresher({}));
  assert.throws(() => createValidatorRefresher({ fetch: () => ({}) , intervalMs: -1 }));
});

// ---- 裁决 ----

test('decideValidator 四种裁决', () => {
  assert.equal(decideValidator({ version: 1 }, null), 'unknown');
  assert.equal(decideValidator({ version: 1 }, { valid: false }), 'invalid');
  assert.equal(decideValidator({ version: 1 }, { valid: true, version: 2 }), 'changed');
  assert.equal(decideValidator({ version: 1 }, { valid: true, version: 1 }), 'ok');
  assert.equal(decideValidator({}, { valid: true }), 'ok');
});

// ---- 带重验证的缓存 ----

test('未命中走 loader 并附带校验器结果', async () => {
  const cache = createValidatedCache({
    fetchValidator: async () => ({ valid: true, version: 1 }),
  });
  let loads = 0;
  const value = await cache.get('p1', async () => { loads += 1; return { sku: 'p1', status: 'on_sale' }; });
  assert.equal(value.status, 'on_sale');
  assert.equal(loads, 1);
  assert.equal(cache.stats().misses, 1);
  assert.equal(cache.entry('p1').validator.version, 1);
});

test('命中且校验器有效：返回缓存值，不再调 loader', async () => {
  const cache = createValidatedCache({
    ttlMs: 6 * 3600_000,
    fetchValidator: async () => ({ valid: true, version: 1 }),
  });
  let loads = 0;
  const loader = async () => { loads += 1; return loads === 1 ? 'v1' : 'v2'; };
  assert.equal(await cache.get('k', loader), 'v1');
  assert.equal(await cache.get('k', loader), 'v1');
  assert.equal(loads, 1);
  const s = cache.stats();
  assert.equal(s.hits, 1);
  assert.equal(s.servedAfterRevalidation, 1);
});

test('每次命中重验证发现下架：下一次读取即换源拿到下架状态', async () => {
  const cl = makeClock();
  const state = mutableDb({ food: { status: 'on_sale', version: 1 } });
  const events = [];
  const cache = createValidatedCache({
    now: cl.now,
    validatorIntervalMs: 0,
    onEvent: (e) => events.push(e.type),
    fetchValidator: async (sku) => {
      const p = state.db[sku];
      return p ? { valid: p.status === 'on_sale', version: p.version, reason: p.status === 'off_shelf' ? 'OFF_SHELF' : null } : { valid: false, reason: 'NOT_FOUND' };
    },
  });
  let loads = 0;
  const loader = async (sku) => { loads += 1; return { ...state.db[sku] }; };

  const before = await cache.get('food', loader);
  assert.equal(before.status, 'on_sale');

  // 运营下架：只改权威库
  state.db.food.status = 'off_shelf';
  state.db.food.version = 2;

  const after = await cache.get('food', loader);
  assert.equal(after.status, 'off_shelf');
  assert.equal(loads, 2);
  assert.equal(cache.stats().invalidDetected, 1);
  assert.ok(events.includes('validator-invalid'));
});

test('间隔模式：最坏传播延迟恰好等于刷新间隔（公式闭环）', async () => {
  const W = 1000; // 可接受陈旧窗口（测试里压缩成 1s）
  const T = refreshIntervalForWindow(W);
  assert.equal(propagationDelayBound(T), T);

  const cl = makeClock();
  const state = mutableDb({ food: { status: 'on_sale', version: 1 } });
  let validatorFetches = 0;
  const cache = createValidatedCache({
    now: cl.now,
    ttlMs: 6 * 3600_000, // 值 TTL 仍是事故里的 6 小时，重验证接管时效
    validatorIntervalMs: T,
    fetchValidator: async (sku) => {
      validatorFetches += 1;
      const p = state.db[sku];
      return { valid: p.status === 'on_sale', version: p.version };
    },
  });
  let loads = 0;
  const loader = async (sku) => { loads += 1; return { ...state.db[sku] }; };

  const t0 = cl.now();
  const d0 = await cache.get('food', loader);
  assert.equal(d0.status, 'on_sale');

  // t=0 下架
  state.db.food.status = 'off_shelf';
  state.db.food.version = 2;

  // 间隔内：校验器快照仍有效，缓存值继续服务——这是被 W 允许的有界陈旧
  cl.tick(T - 1);
  const dStale = await cache.get('food', loader);
  assert.equal(dStale.status, 'on_sale');
  assert.equal(loads, 1);
  assert.equal(validatorFetches, 1);
  assert.ok(cl.now() - t0 < T);

  // 到刷新点：校验器回源发现失效，下一次读取换源
  cl.tick(1);
  const dFresh = await cache.get('food', loader);
  assert.equal(dFresh.status, 'off_shelf');
  assert.equal(loads, 2);
  assert.equal(validatorFetches, 2);
  // 传播延迟上界 = T：下架发生在 t0，生效不晚于 t0 + T
  assert.ok(cl.now() - t0 <= propagationDelayBound(T));
});

test('校验器版本前进但仍有效：版本变化也触发换源', async () => {
  let version = 1;
  const cache = createValidatedCache({
    validatorIntervalMs: 0,
    fetchValidator: async () => ({ valid: true, version }),
  });
  let loads = 0;
  const loader = async () => { loads += 1; return { rev: loads }; };
  assert.equal((await cache.get('k', loader)).rev, 1);
  version = 2;
  assert.equal((await cache.get('k', loader)).rev, 2);
  assert.equal(cache.stats().changedDetected, 1);
});

test('校验器有效但值 TTL 到期：TTL 外层兜底回源', async () => {
  const cl = makeClock();
  const cache = createValidatedCache({
    now: cl.now,
    ttlMs: 100,
    validatorIntervalMs: 10_000, // 校验器快照一直新鲜
    fetchValidator: async () => ({ valid: true, version: 1 }),
  });
  let loads = 0;
  const loader = async () => { loads += 1; return `v${loads}`; };
  assert.equal(await cache.get('k', loader), 'v1');
  cl.tick(101);
  assert.equal(await cache.get('k', loader), 'v2');
  assert.equal(cache.stats().ttlReloads, 1);
});

test('显式 invalidate 立即摘除并遗忘校验器快照', async () => {
  let validatorCalls = 0;
  const cache = createValidatedCache({
    validatorIntervalMs: 10_000,
    fetchValidator: async () => { validatorCalls += 1; return { valid: true }; },
  });
  let loads = 0;
  const loader = async () => { loads += 1; return `v${loads}`; };
  await cache.get('k', loader);
  cache.invalidate('k');
  assert.equal(cache.has('k'), false);
  await cache.get('k', loader);
  assert.equal(loads, 2);
  assert.equal(validatorCalls, 2); // forget 后校验器也重新回源
});

test('取舍可观测：每命中都查 vs 间隔复用的校验查询数', async () => {
  const mk = (intervalMs) => createValidatedCache({
    validatorIntervalMs: intervalMs,
    fetchValidator: async () => ({ valid: true, version: 1 }),
  });
  let loadsA = 0;
  const cacheEvery = mk(0);
  const loaderA = async () => { loadsA += 1; return 'a'; };
  for (let i = 0; i < 5; i += 1) await cacheEvery.get('k', loaderA);
  assert.equal(cacheEvery.stats().validator.sourceFetches, 5);

  const cl = makeClock();
  let loadsB = 0;
  const cacheInterval = createValidatedCache({
    now: cl.now,
    validatorIntervalMs: 60_000,
    fetchValidator: async () => ({ valid: true, version: 1 }),
  });
  const loaderB = async () => { loadsB += 1; return 'b'; };
  for (let i = 0; i < 5; i += 1) await cacheInterval.get('k', loaderB);
  assert.equal(cacheInterval.stats().validator.sourceFetches, 1);
  assert.equal(cacheInterval.stats().validator.localReuses, 4);
});

test('并发同 key 加载合并为一次 loader', async () => {
  const cache = createValidatedCache({ fetchValidator: async () => ({ valid: true }) });
  let loads = 0;
  let resolveLoader;
  const pending = new Promise((resolve) => { resolveLoader = resolve; });
  const loader = () => { loads += 1; return pending; };
  const p1 = cache.get('k', loader);
  const p2 = cache.get('k', loader);
  assert.equal(loads, 1); // 第二个调用并入同一个 in-flight 加载
  resolveLoader('same');
  const results = await Promise.all([p1, p2]);
  assert.deepEqual(results, ['same', 'same']);
  assert.equal(loads, 1);
});

test('命中时校验器抛错：不赌缓存，直接回源拿最新值', async () => {
  let validatorCalls = 0;
  const cache = createValidatedCache({
    validatorIntervalMs: 0,
    fetchValidator: async () => {
      validatorCalls += 1;
      if (validatorCalls >= 2) throw new Error('validator down');
      return { valid: true, version: 1 };
    },
  });
  let loads = 0;
  const loader = async () => { loads += 1; return `fresh-${loads}`; };
  assert.equal(await cache.get('k', loader), 'fresh-1'); // 首次未命中，加载并附校验器
  // 第二次命中：校验器检查抛错 -> 回源
  assert.equal(await cache.get('k', loader), 'fresh-2');
  assert.equal(loads, 2);
  assert.ok(cache.stats().hits === 1);
});
