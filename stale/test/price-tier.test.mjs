
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MINUTE_MS,
  HOUR_MS,
  DAY_MS,
  TIER_IDS,
  classifyPriceTier,
  classifyByFrequency,
  intervalFromChangesPerDay,
  frequencySummary,
  resolveCategoryPolicy,
  degradationDecision,
  CATEGORY_PRICE_POLICIES,
  UnknownCategoryError,
} from '../src/price-tier.mjs';

test('频率换算口径自洽', () => {
  const f = frequencySummary(HOUR_MS);
  assert.equal(f.changesPerHour, 1);
  assert.equal(f.changesPerDay, 24);
  assert.equal(intervalFromChangesPerDay(24), HOUR_MS);
  assert.equal(intervalFromChangesPerDay(144), 10 * MINUTE_MS);
});

test('非法间隔抛 RangeError', () => {
  assert.throws(() => classifyPriceTier(0), RangeError);
  assert.throws(() => classifyPriceTier(-1), RangeError);
  assert.throws(() => classifyPriceTier(NaN), RangeError);
  assert.throws(() => intervalFromChangesPerDay(0), RangeError);
});

test('秒杀档：几分钟一变，禁止降级，maxStale 为 0', () => {
  for (const t of [1 * MINUTE_MS, 3 * MINUTE_MS, 9.9 * MINUTE_MS, 10 * MINUTE_MS]) {
    const tier = classifyPriceTier(t);
    assert.equal(tier.id, TIER_IDS.FLASH, `T=${t} 应归 flash`);
    assert.equal(tier.degradeAllowed, false);
    assert.equal(tier.maxStaleMs, 0);
  }
});

test('活动档：10 分钟到 2 小时，允许降级，年龄上限为半个周期', () => {
  const t30 = classifyPriceTier(30 * MINUTE_MS);
  assert.equal(t30.id, TIER_IDS.HOT);
  assert.equal(t30.degradeAllowed, true);
  assert.equal(t30.maxStaleMs, 15 * MINUTE_MS);

  const t2h = classifyPriceTier(2 * HOUR_MS);
  assert.equal(t2h.id, TIER_IDS.HOT, '边界 2h 归入 hot（更敏感档）');
  assert.equal(t2h.maxStaleMs, HOUR_MS);
});

test('日频档：2 小时到 24 小时', () => {
  const t6 = classifyPriceTier(6 * HOUR_MS);
  assert.equal(t6.id, TIER_IDS.DAILY);
  assert.equal(t6.maxStaleMs, 3 * HOUR_MS);

  const t24 = classifyPriceTier(DAY_MS);
  assert.equal(t24.id, TIER_IDS.DAILY, '边界 24h 归入 daily');
  assert.equal(t24.maxStaleMs, 12 * HOUR_MS);
});

test('低频档：超过 24 小时', () => {
  const t7 = classifyPriceTier(7 * DAY_MS);
  assert.equal(t7.id, TIER_IDS.STABLE);
  assert.equal(t7.degradeAllowed, true);
  assert.equal(t7.maxStaleMs, Math.floor(7 * DAY_MS / 2));
});

test('按每天调价次数定档与按间隔一致', () => {
  assert.equal(classifyByFrequency({ changesPerDay: 288 }).id, TIER_IDS.FLASH); // 5min
  assert.equal(classifyByFrequency({ changesPerDay: 144 }).id, TIER_IDS.FLASH); // 10min 边界
  assert.equal(classifyByFrequency({ changesPerDay: 48 }).id, TIER_IDS.HOT); // 30min
  assert.equal(classifyByFrequency({ changesPerDay: 24 }).id, TIER_IDS.HOT); // 1h
  assert.equal(classifyByFrequency({ changesPerDay: 2 }).id, TIER_IDS.DAILY); // 12h
  assert.equal(classifyByFrequency({ changesPerDay: 0.5 }).id, TIER_IDS.STABLE); // 2d
});

test('品类目录：秒杀品类必须是 flash 且禁止降级', () => {
  const flash = resolveCategoryPolicy('flash-sale');
  assert.equal(flash.category, 'flash-sale');
  assert.equal(flash.id, TIER_IDS.FLASH);
  assert.equal(flash.degradeAllowed, false);
  assert.equal(flash.changeIntervalMs, 3 * MINUTE_MS);

  const campaign = resolveCategoryPolicy('campaign');
  assert.equal(campaign.id, TIER_IDS.HOT);
  assert.equal(campaign.degradeAllowed, true);
  assert.equal(campaign.maxStaleMs, HOUR_MS); // T=2h 的一半
});

test('目录里每个品类都能定档且频率为正', () => {
  for (const [key, entry] of Object.entries(CATEGORY_PRICE_POLICIES)) {
    const p = resolveCategoryPolicy(key);
    assert.ok(p.changeIntervalMs > 0);
    assert.ok([TIER_IDS.FLASH, TIER_IDS.HOT, TIER_IDS.DAILY, TIER_IDS.STABLE].includes(p.id));
    if (p.id === TIER_IDS.FLASH) assert.equal(p.degradeAllowed, false);
  }
});

test('未登记品类抛 UnknownCategoryError（配置期就暴露）', () => {
  assert.throws(() => resolveCategoryPolicy('unknown-category'), UnknownCategoryError);
  assert.throws(() => resolveCategoryPolicy(null), UnknownCategoryError);
});

test('原型链键 __proto__/constructor 不得穿透目录命中继承成员', () => {
  assert.throws(() => resolveCategoryPolicy('__proto__'), UnknownCategoryError);
  assert.throws(() => resolveCategoryPolicy('constructor'), UnknownCategoryError);
  // 目录本身未被污染
  assert.equal({}.polluted, undefined);
});

test('支持内联品类策略对象与显式 maxStaleMs 收紧', () => {
  const p = resolveCategoryPolicy({ category: 'x', name: 'X', changeIntervalMs: HOUR_MS, maxStaleMs: 60_000 });
  assert.equal(p.id, TIER_IDS.HOT);
  assert.equal(p.maxStaleMs, 60_000);
});

test('degradationDecision：flash 任何年龄都不允许服务', () => {
  const flash = classifyPriceTier(3 * MINUTE_MS);
  assert.deepEqual(degradationDecision(flash, 0), {
    serve: false, reason: 'tier_disallows_degradation', ageMs: 0, maxStaleMs: 0,
  });
  const d = degradationDecision(flash, HOUR_MS);
  assert.equal(d.serve, false);
  assert.equal(d.reason, 'tier_disallows_degradation');
});

test('degradationDecision：可降级档在年龄上限内服务，超限拒绝', () => {
  const hot = classifyPriceTier(2 * HOUR_MS); // maxStale = 1h
  assert.equal(degradationDecision(hot, 59 * MINUTE_MS).serve, true);
  assert.equal(degradationDecision(hot, HOUR_MS).serve, true, '恰好等于上限允许');
  const over = degradationDecision(hot, HOUR_MS + 1);
  assert.equal(over.serve, false);
  assert.equal(over.reason, 'stale_age_exceeds_tier_max');
});

test('degradationDecision 对负年龄（时钟回拨）归一为 0', () => {
  const hot = classifyPriceTier(2 * HOUR_MS);
  assert.equal(degradationDecision(hot, -5000).ageMs, 0);
  assert.equal(degradationDecision(hot, -5000).serve, true);
});
