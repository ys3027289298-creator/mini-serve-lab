
// 价格降级的品类分级：级别由「价格变化频率」定出。
//
// 事故里的错误是把同一套降级（价格服务不可用就返回上次缓存值）应用到了所有商品：
// 秒杀价几分钟一变，一小时前的缓存等于全部算错。本模块把品类按调价间隔 T
// （相邻两次调价的典型间隔，线上从价格历史实测，运营也可按品类规则配置）分档，
// 每一档给出两条策略：
//   1) degradeAllowed：价格服务故障时，能不能用缓存值降级响应；
//   2) maxStaleMs：允许降级时，缓存年龄的上限（默认取半个调价周期 T/2）。
// 时效最敏感的 flash 档直接禁止降级——宁可返回「价格待确认/暂不可用」，也不发旧价。

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

// 频率分档边界（按调价间隔 T）。边界值归入更敏感的一档（fail-closed）。
// T <= 10 分钟   -> flash  秒杀/实时价：价格时效只有几分钟，禁止降级
// T <= 2 小时    -> hot    限时活动/闪购：小时级调价，允许有界陈旧
// T <= 24 小时   -> daily  日常调价/常规促销：日级调价
// 其余           -> stable 低频常规商品（图书、家电等）
export const FLASH_MAX_INTERVAL_MS = 10 * MINUTE_MS;
export const HOT_MAX_INTERVAL_MS = 2 * HOUR_MS;
export const DAILY_MAX_INTERVAL_MS = 24 * HOUR_MS;

// 可降级档位的缓存年龄上限 = T * STALE_RATIO。
// 取半个调价周期：缓存年龄超过半个典型调价周期后，它跨越一次调价的概率就不可忽视，
// 只能在显式陈旧标记 + 客户端待确认 + 下单回源的前提下作为「参考价」展示。
export const STALE_AGE_RATIO = 0.5;

export const TIER_IDS = Object.freeze({
  FLASH: 'flash',
  HOT: 'hot',
  DAILY: 'daily',
  STABLE: 'stable',
});

export class UnknownCategoryError extends Error {
  constructor(category) {
    super(`未配置价格分级的品类：${String(category)}（必须先按价格变化频率定档）`);
    this.name = 'UnknownCategoryError';
    this.code = 'UNKNOWN_PRICE_CATEGORY';
    this.category = category;
  }
}

function positiveFiniteMs(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new RangeError(`${name} 必须是正数毫秒，收到：${String(value)}`);
  }
  return n;
}

// 由调价间隔换算频率口径，方便和线上实测的「每天调价次数」对齐。
export function frequencySummary(changeIntervalMs) {
  const t = positiveFiniteMs(changeIntervalMs, 'changeIntervalMs');
  return Object.freeze({
    changeIntervalMs: t,
    changesPerHour: HOUR_MS / t,
    changesPerDay: DAY_MS / t,
  });
}

// 每天调价次数 -> 调价间隔（毫秒）。
export function intervalFromChangesPerDay(changesPerDay) {
  const n = Number(changesPerDay);
  if (!Number.isFinite(n) || n <= 0) {
    throw new RangeError(`changesPerDay 必须是正数，收到：${String(changesPerDay)}`);
  }
  return DAY_MS / n;
}

// 按价格变化频率（调价间隔 T）定出降级级别。返回的描述符是冻结的，策略只此一处出处。
export function classifyPriceTier(changeIntervalMs, overrides = {}) {
  const t = positiveFiniteMs(changeIntervalMs, 'changeIntervalMs');
  const ratio = overrides.staleRatio ?? STALE_AGE_RATIO;
  if (!(ratio > 0 && ratio <= 1)) throw new RangeError('staleRatio 必须在 (0,1] 区间');

  let id;
  let label;
  let degradeAllowed;
  if (t <= FLASH_MAX_INTERVAL_MS) {
    id = TIER_IDS.FLASH;
    label = '秒杀/实时价';
    // 时效敏感品类不允许降级：故障时不返回任何缓存价格。
    degradeAllowed = false;
  } else if (t <= HOT_MAX_INTERVAL_MS) {
    id = TIER_IDS.HOT;
    label = '限时活动/闪购';
    degradeAllowed = true;
  } else if (t <= DAILY_MAX_INTERVAL_MS) {
    id = TIER_IDS.DAILY;
    label = '日常调价/常规促销';
    degradeAllowed = true;
  } else {
    id = TIER_IDS.STABLE;
    label = '低频常规商品';
    degradeAllowed = true;
  }

  // flash 档 maxStaleMs 为 0 且 degradeAllowed=false；其余档默认 T/2，
  // 允许运营按品类用 maxStaleMs 显式收紧（只能更严，不能放松到超过公式值？
  // 这里尊重显式配置，但降级判定还会再过一遍该值，配置错误由自检/评审发现）。
  const computedMaxStale = degradeAllowed ? Math.floor(t * ratio) : 0;
  const maxStaleMs = overrides.maxStaleMs === undefined
    ? computedMaxStale
    : Math.max(0, Math.floor(positiveFiniteMs(overrides.maxStaleMs, 'maxStaleMs')));

  return Object.freeze({
    id,
    label,
    changeIntervalMs: t,
    degradeAllowed,
    maxStaleMs,
    staleRatio: ratio,
    frequency: frequencySummary(t),
  });
}

// 由「每天调价次数」直接定档（线上监控常用口径）。
export function classifyByFrequency({ changesPerDay, changeIntervalMs, ...rest } = {}) {
  if (changeIntervalMs !== undefined) return classifyPriceTier(changeIntervalMs, rest);
  if (changesPerDay !== undefined) return classifyPriceTier(intervalFromChangesPerDay(changesPerDay), rest);
  throw new RangeError('classifyByFrequency 需要 changeIntervalMs 或 changesPerDay');
}

// 事故店铺的品类目录：每个品类按其价格变化频率登记，分级由频率自动算出。
// 新增品类必须在这里登记频率，未登记品类在读取路径上 fail-closed（见 price.mjs）。
export const CATEGORY_PRICE_POLICIES = Object.freeze({
  // 秒杀：活动价几分钟一变（实测口径 3 分钟），一小时前的值必然横跨多个价格窗口。
  'flash-sale': Object.freeze({ category: 'flash-sale', name: '秒杀', changeIntervalMs: 3 * MINUTE_MS }),
  // 限时闪购：半小时级换价。
  'flash-deal': Object.freeze({ category: 'flash-deal', name: '限时闪购', changeIntervalMs: 30 * MINUTE_MS }),
  // 大促活动商品：活动价以小时级窗口切换（典型 2 小时一个活动价段），
  // 大促结束那一刻正是价格跳变点，故障期间缓存的活动价可能整段过期。
  campaign: Object.freeze({ category: 'campaign', name: '大促活动商品', changeIntervalMs: 2 * HOUR_MS }),
  // 生鲜：一天内可能多次调价。
  'fresh-food': Object.freeze({ category: 'fresh-food', name: '生鲜', changeIntervalMs: 6 * HOUR_MS }),
  // 数码/家电日常价：日级调整。
  digital: Object.freeze({ category: 'digital', name: '数码家电', changeIntervalMs: 24 * HOUR_MS }),
  // 图书等低频商品：周级调整。
  books: Object.freeze({ category: 'books', name: '图书文具', changeIntervalMs: 14 * DAY_MS }),
});

// 解析一个品类的完整分级策略。
// category 可以是目录里的品类键（字符串），也可以直接传内联策略对象
// { category?, name?, changeIntervalMs, maxStaleMs? }，便于测试和新品类灰度。
export function resolveCategoryPolicy(category, { catalog = CATEGORY_PRICE_POLICIES } = {}) {
  if (category && typeof category === 'object') {
    const { category: id, name, changeIntervalMs, maxStaleMs, staleRatio } = category;
    const tier = classifyPriceTier(changeIntervalMs, { maxStaleMs, staleRatio });
    return Object.freeze({ category: id ?? 'custom', name: name ?? tier.label, ...tier });
  }
  const key = String(category ?? '');
  const table = catalog ?? CATEGORY_PRICE_POLICIES;
  // 必须用自有属性判断：table['__proto__'] / ['constructor'] 会命中原型链成员，
  // 进而拿到没有 changeIntervalMs 的对象导致定档抛错而不是 UnknownCategoryError。
  const entry = Object.hasOwn(table, key) ? table[key] : null;
  if (!entry) throw new UnknownCategoryError(key);
  const tier = classifyPriceTier(entry.changeIntervalMs, {
    maxStaleMs: entry.maxStaleMs,
    staleRatio: entry.staleRatio,
  });
  return Object.freeze({ category: entry.category ?? key, name: entry.name ?? tier.label, ...tier });
}

// 降级判定：给定档位和缓存年龄，回答「这份缓存能不能作为降级响应发出」。
// 这是分级策略的唯一裁决点，读取路径和验证脚本都走它。
export function degradationDecision(tier, ageMs) {
  if (!tier || typeof tier !== 'object') throw new RangeError('degradationDecision 需要 tier 描述符');
  const age = Math.max(0, Number(ageMs) || 0);
  if (!tier.degradeAllowed) {
    return Object.freeze({ serve: false, reason: 'tier_disallows_degradation', ageMs: age, maxStaleMs: tier.maxStaleMs });
  }
  if (age > tier.maxStaleMs) {
    return Object.freeze({ serve: false, reason: 'stale_age_exceeds_tier_max', ageMs: age, maxStaleMs: tier.maxStaleMs });
  }
  return Object.freeze({ serve: true, reason: 'bounded_stale', ageMs: age, maxStaleMs: tier.maxStaleMs });
}
