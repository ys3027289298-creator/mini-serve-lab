
// 事故上半段：下架后详情缓存发生了什么。
// 对照三种读取策略：
//   A. 基线 createCache：只靠 6 小时 TTL 过期 —— 过期的六个小时就是可下单窗口
//   B. createValidatedCache（每次命中查校验器）—— 下架后下一次读取即生效
//   C. createValidatedCache（校验器按可接受窗口刷新）—— 传播延迟 <= 刷新间隔 = W
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache } from '../../cache/src/cache.mjs';
import {
  createValidatedCache,
  refreshIntervalForWindow,
  propagationDelayBound,
} from '../src/validated-cache.mjs';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const FOOD = 'sku-near-expiry-yogurt';

function makeClock(start = 1_765_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function makeCatalog() {
  const db = new Map([
    [FOOD, { sku: FOOD, name: '临期酸奶批次B20261201', status: 'on_sale', price: 12.9, version: 1 }],
  ]);
  return {
    get: (sku) => ({ ...db.get(sku) }),
    delist(sku, reason = 'near_expiry_recall', at) {
      const p = db.get(sku);
      p.status = 'off_shelf';
      p.offShelfReason = reason;
      p.delistedAt = at;
      p.version += 1;
      return { ...p };
    },
  };
}

function validatorOf(catalog) {
  return async (sku) => {
    const p = catalog.get(sku);
    return p ? { valid: p.status === 'on_sale', version: p.version, reason: p.status === 'off_shelf' ? p.offShelfReason : null } : { valid: false, reason: 'NOT_FOUND' };
  };
}

test('反例基线：只靠 6 小时 TTL，下架后窗口内详情照常展示', async () => {
  const cl = makeClock();
  const catalog = makeCatalog();
  const cache = createCache({ ttlMs: SIX_HOURS_MS, now: cl.now });

  let loads = 0;
  // 基线 createCache 的 loader 不接收 key（与既有 cache 模块 API 一致），这里固定读事故商品
  const loader = async () => { loads += 1; return catalog.get(FOOD); };

  const opened = await cache.get(FOOD, loader);
  assert.equal(opened.status, 'on_sale');

  // 运营下架：只改数据库状态，没有通知缓存
  catalog.delist(FOOD, 'near_expiry_recall', cl.now());

  // 过了 5 小时 59 分 59 秒，仍在 6 小时 TTL 窗口内
  cl.tick(SIX_HOURS_MS - 1000);
  const stillCached = await cache.get(FOOD, loader);
  assert.equal(stillCached.status, 'on_sale', 'TTL 窗口内缓存值仍是在售');
  assert.equal(loads, 1, '缓存没有回源，下架对详情页不可见');

  // 恰好到 6 小时边界，TTL 过期才回源看到下架
  cl.tick(1000);
  const afterTtl = await cache.get(FOOD, loader);
  assert.equal(afterTtl.status, 'off_shelf');
  assert.equal(loads, 2);

  // 式子：纯过期策略下，失效传播窗口 = TTL = 6h
  assert.equal(SIX_HOURS_MS, 21600_000);
});

test('修复 A：每次命中前重验证，下架在下一次详情读取即生效', async () => {
  const cl = makeClock();
  const catalog = makeCatalog();
  const cache = createValidatedCache({
    now: cl.now,
    validatorIntervalMs: 0, // 每次命中都查校验器
    fetchValidator: validatorOf(catalog),
  });

  let loads = 0;
  const loader = async (sku) => { loads += 1; return catalog.get(sku); };

  assert.equal((await cache.get(FOOD, loader)).status, 'on_sale');
  catalog.delist(FOOD, 'near_expiry_recall', cl.now());
  // 时钟不推进：下一次读取就必须发现
  const next = await cache.get(FOOD, loader);
  assert.equal(next.status, 'off_shelf');
  assert.equal(cache.stats().invalidDetected, 1);
  assert.equal(loads, 2);
});

test('修复 B：校验器刷新间隔由可接受陈旧窗口定出，传播延迟有上界', async () => {
  const acceptableWindowMs = 60_000; // 业务对临期食品可接受的最大陈旧窗口：1 分钟
  const refreshIntervalMs = refreshIntervalForWindow(acceptableWindowMs);
  assert.equal(refreshIntervalMs, acceptableWindowMs);
  assert.equal(propagationDelayBound(refreshIntervalMs), refreshIntervalMs);
  // 相比 6 小时 TTL 反例，可下单的陈旧窗口缩小 360 倍
  assert.ok(refreshIntervalMs < SIX_HOURS_MS);
  assert.equal(SIX_HOURS_MS / refreshIntervalMs, 360);

  const cl = makeClock();
  const catalog = makeCatalog();
  let validatorFetches = 0;
  const cache = createValidatedCache({
    now: cl.now,
    ttlMs: SIX_HOURS_MS,
    validatorIntervalMs: refreshIntervalMs,
    fetchValidator: async (sku) => { validatorFetches += 1; return validatorOf(catalog)(sku); },
  });

  let loads = 0;
  const loader = async (sku) => { loads += 1; return catalog.get(sku); };

  await cache.get(FOOD, loader);
  catalog.delist(FOOD, 'near_expiry_recall', cl.now());

  // W-1：校验器快照未到刷新点，允许有界陈旧
  cl.tick(refreshIntervalMs - 1);
  assert.equal((await cache.get(FOOD, loader)).status, 'on_sale');

  // 到 W：校验器刷新发现下架，详情立即换成下架状态
  cl.tick(1);
  const view = await cache.get(FOOD, loader);
  assert.equal(view.status, 'off_shelf');
  assert.equal(validatorFetches, 2);
});
