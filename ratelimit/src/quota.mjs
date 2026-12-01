// 分布式限流的全局额度分配。
//
// 事故背景：限流按单实例配置（每实例 2000），8 个实例合计 16000；
// 压测只打 2000 QPS，任何单实例都碰不到 2000，于是限流不触发、错误率却上去了。
// 正确口径：全局上限 G 只配置一次，再按当前实例数 n 分到各实例（单实例额度 ≈ G/n）。
//
// 本文件分三层，全部纯计算与确定性状态机：
//   1. apportion / splitGlobal / startupQuota
//      最大余数法（Hamilton）整数分摊：任何一轮分配的额度之和严格等于 G，
//      零头要么 +1 发给小数部分最大的实例，不搞「全员向上取整」（合计超 G），
//      也不搞「全员向下取整」（总量缺口），更不把扣减固定压在编号最小的实例上。
//   2. reconcileQuotas / createQuotaCoordinator / tunePeriodForChurn
//      启动均分之后，实例定期上报实际用量，协调者按「β 保底地板 + 余量按需求加权」
//      微调；成员扩缩容时按新成员集立即重算；微调周期由实例数变化频率决定。
//   3. createQuotaGuard / createStartupGuard
//      实例本地执行面：持有最近一次额度，复用 tokenBucket 做本地令牌桶。
//      协调者只是控制面规划者、不在请求路径上；它挂了实例按最后额度继续限流，
//      既不会全放行（等于没限流）也不会全拒绝（等于全站故障）。
//
// 确定性约定：核心函数不使用 Math.random / Date.now；并列时按实例 id 字典序决胜；
// 同一组输入（同一份用量快照、同一成员集）重算任意次，额度完全一致。

import { tokenBucket } from './ratelimit.mjs';

/** 零头处理允许的单实例相对误差上界（任务约束：不超过两成）。 */
export const REMAINDER_TOLERANCE = 0.2;

function isPositiveInteger(x) {
  return Number.isInteger(x) && x > 0;
}

/**
 * 把成员描述规范化为 { id, key, weight } 列表，并拒绝空集与重复 id。
 * 入参可以是 id 数组（['a', 2]）或对象数组（[{ id: 'a', weight: 2 }]）。
 */
function normalizeMembers(members) {
  const list = Array.isArray(members) ? members : [];
  if (list.length === 0) throw new RangeError('members must be a non-empty array');
  const seen = new Set();
  return list.map((m, i) => {
    const rawId = typeof m === 'object' && m !== null ? m.id : m;
    if (rawId === undefined || rawId === null || rawId === '') {
      throw new RangeError(`member at index ${i} is missing an id`);
    }
    const key = String(rawId);
    if (seen.has(key)) throw new RangeError(`duplicate member id: ${rawId}`);
    seen.add(key);
    const weight = typeof m === 'object' && m !== null && m.weight !== undefined ? m.weight : 1;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`weight for member ${rawId} must be a finite non-negative number`);
    }
    return { id: rawId, key, weight };
  });
}

/**
 * 最大余数法整数分摊（Hamilton apportionment）。
 *
 * 把整数总量 total 按权重 w_i 分成整数份 q_i：
 *   exact_i = total * w_i / Σw      （理想份额，可为小数）
 *   base_i  = floor(exact_i)
 *   extra   = total - Σbase_i        （零头份数，0 ≤ extra < n）
 * 余下 extra 个 +1 发给 fractional part 最大的 extra 个实例；
 * 小数并列时按 id 字典序升序打破——确定性决胜，且与入参数组顺序无关。
 *
 * 保证：Σ q_i === total（不超全局、不留缺口）；每个 q_i ∈ {floor(exact_i), ceil(exact_i)}。
 *
 * @returns {{
 *   total:number, remainder:number,
 *   quotas: Record<string, number>,
 *   rows: Array<{id:*, exact:number, base:number, quota:number, fractional:number, extra:boolean, relError:number}>
 * }}
 */
export function apportion(total, members) {
  if (!isPositiveInteger(total)) throw new RangeError('total must be a positive integer');
  const ms = normalizeMembers(members);
  const weights = ms.map((m) => m.weight);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (weightSum <= 0) throw new RangeError('sum of weights must be positive');

  // 先算 w/W 再乘 total，减小浮点误差；exact_i 是该实例的理想（小数）份额。
  const exact = weights.map((w) => total * (w / weightSum));
  const base = exact.map((x) => Math.floor(x));
  const baseSum = base.reduce((a, b) => a + b, 0);
  // extra 是整数（total 与 base 都是整数），数学上 0 <= extra < n。
  let extra = total - baseSum;
  if (extra < 0) extra = 0; // 浮点保护，正常输入不会走到
  extra = Math.min(extra, ms.length);

  const fractional = exact.map((x, i) => x - base[i]);
  const order = ms.map((_, i) => i).sort((a, b) => {
    if (fractional[b] !== fractional[a]) return fractional[b] - fractional[a];
    const ka = ms[a].key;
    const kb = ms[b].key;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const boosted = new Set(order.slice(0, extra));

  const quotas = {};
  const rows = ms.map((m, i) => {
    const quota = base[i] + (boosted.has(i) ? 1 : 0);
    quotas[m.key] = quota;
    const relError = exact[i] > 0
      ? Math.abs(quota - exact[i]) / exact[i]
      : (quota === 0 ? 0 : Number.POSITIVE_INFINITY);
    return {
      id: m.id,
      exact: exact[i],
      base: base[i],
      quota,
      fractional: fractional[i],
      extra: boosted.has(i),
      relError,
    };
  });

  return { total, remainder: extra, quotas, rows };
}

/**
 * 启动均分：全局上限 G 按实例数 n 平均分配（权重全 1 的最大余数法）。
 * 例：splitGlobal(16000, 8 个 id) => 每实例 2000；
 *     splitGlobal(16000, 7 个 id) => 5 个 2286、2 个 2285，合计严格 16000。
 */
export function splitGlobal(globalLimit, instanceIds) {
  return apportion(globalLimit, (Array.isArray(instanceIds) ? instanceIds : []).map((id) => ({ id, weight: 1 })));
}

/**
 * 实例启动时不依赖协调者，仅凭服务发现拿到的实例 id 列表本地算出自己的额度。
 * 这是协调者不可用时的保底路径：每个实例算同一份确定性结果。
 */
export function startupQuota({ globalLimit, instanceIds, selfId }) {
  const plan = splitGlobal(globalLimit, instanceIds);
  const key = String(selfId);
  if (!Object.prototype.hasOwnProperty.call(plan.quotas, key)) {
    throw new RangeError(`selfId ${String(selfId)} is not in instanceIds`);
  }
  return plan.quotas[key];
}

/**
 * 周期微调：在均分骨架上按实际用量把余量向忙实例倾斜，同时给慢节点留保底。
 *
 * 分配式（β = floorRatio，默认 0.5）：
 *   floorEach = floor(β · G / n)                 每个实例的保底额度（慢节点也有）
 *   residual  = G − n · floorEach                可微调余量（含取整零头）
 *   q_i       = floorEach + apportion(residual, demand_i).q_i
 *
 * demand_i 取上报的 used + rejected（被拒绝量同样说明需求未满足）；
 * 未上报（null/undefined，如新实例首轮）按中性权重 1；全部上报为 0 时余量均分。
 *
 * 不变量：Σ q_i === G；q_i ≥ floorEach；结果只依赖入参快照，可重算对账。
 */
export function reconcileQuotas({ globalLimit, members, reports = {}, floorRatio = 0.5 } = {}) {
  if (!isPositiveInteger(globalLimit)) throw new RangeError('globalLimit must be a positive integer');
  if (typeof floorRatio !== 'number' || !Number.isFinite(floorRatio) || floorRatio < 0 || floorRatio > 1) {
    throw new RangeError('floorRatio must be a number in [0, 1]');
  }
  const ms = normalizeMembers(members);
  const n = ms.length;

  const floorEach = Math.floor((floorRatio * globalLimit) / n);
  const floorTotal = floorEach * n;
  const residual = globalLimit - floorTotal;

  const demands = ms.map((m) => {
    const report = reports[m.id] !== undefined ? reports[m.id] : reports[m.key];
    if (report === undefined || report === null) return 1; // 无信号：中性
    const value = typeof report === 'number'
      ? report
      : (report.used ?? 0) + (report.rejected ?? 0);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`report for member ${m.id} must be a non-negative number or { used, rejected }`);
    }
    return value;
  });
  const demandSum = demands.reduce((a, b) => a + b, 0);
  const residualMembers = residual === 0
    ? []
    : ms.map((m, i) => ({ id: m.id, weight: demandSum > 0 ? demands[i] : 1 }));

  const dist = residual === 0
    ? { quotas: Object.fromEntries(ms.map((m) => [m.key, 0])), rows: [], remainder: 0 }
    : apportion(residual, residualMembers);

  const quotas = {};
  const rows = ms.map((m) => {
    const extra = dist.quotas[m.key] ?? 0;
    const quota = floorEach + extra;
    quotas[m.key] = quota;
    return { id: m.id, floor: floorEach, residualQuota: extra, quota };
  });

  return { globalLimit, floorRatio, floorEach, residual, quotas, rows, total: globalLimit };
}

/**
 * 用量指数平滑：ema = α·sample + (1−α)·previous。
 * α 越小越平滑（周期短、上报抖时用小 α 压额度抖动）；previous 为 null 时首值取样本。
 */
export function ema(previous, sample, alpha = 0.5) {
  if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0) {
    throw new RangeError('sample must be a finite non-negative number');
  }
  if (previous !== null && previous !== undefined
      && (typeof previous !== 'number' || !Number.isFinite(previous) || previous < 0)) {
    throw new RangeError('previous must be null or a finite non-negative number');
  }
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
    throw new RangeError('alpha must be a number in (0, 1]');
  }
  if (previous === null || previous === undefined) return sample;
  return alpha * sample + (1 - alpha) * previous;
}

/**
 * 微调周期由实例数变化频率决定（变化越快周期越短，但有下限防抖动）：
 *   period = clamp(round(maxMs / (1 + changesPerMin · sensitivity)), minMs, maxMs)
 * 无扩缩容时用 maxMs（少协调、少抖动）；变更频繁时向 minMs 收敛。
 * 纯函数、单调不增、结果确定。
 */
export function tunePeriodForChurn({
  changesPerMin = 0,
  minMs = 5_000,
  maxMs = 60_000,
  sensitivity = 1,
} = {}) {
  if (typeof changesPerMin !== 'number' || !Number.isFinite(changesPerMin) || changesPerMin < 0) {
    throw new RangeError('changesPerMin must be a finite non-negative number');
  }
  if (typeof minMs !== 'number' || !Number.isFinite(minMs) || minMs <= 0) throw new RangeError('minMs must be positive');
  if (typeof maxMs !== 'number' || !Number.isFinite(maxMs) || maxMs < minMs) throw new RangeError('maxMs must be >= minMs');
  if (typeof sensitivity !== 'number' || !Number.isFinite(sensitivity) || sensitivity <= 0) {
    throw new RangeError('sensitivity must be positive');
  }
  const raw = maxMs / (1 + changesPerMin * sensitivity);
  return Math.max(minMs, Math.min(maxMs, Math.round(raw)));
}

/**
 * 协调者（控制面规划器）：维护成员集、用量 EMA 与最近一轮计划。
 *
 * - register/unregister：扩缩容事件，记入 churn 窗口用于动态周期；
 *   实践中成员变化后应立即 `reconcile({ force: true })`，不必等周期。
 * - report：实例上报一个周期的用量（可带 rejected），做 EMA 平滑。
 * - reconcile：周期门控（周期内重算返回同一计划对象）；force 跳过门控。
 *
 * 协调者本身不参与请求放行；它产出的 quotas 下发给各实例的 createQuotaGuard。
 * 所有时间只走注入的 now，因此固定事件脚本重放两次，计划序列完全一致。
 */
export function createQuotaCoordinator({
  globalLimit,
  now = () => Date.now(),
  periodMs = null,            // 给定则用静态周期；不给则按 churn 频率动态计算
  churnWindowMs = 60_000,
  minPeriodMs = 5_000,
  maxPeriodMs = 60_000,
  churnSensitivity = 1,
  floorRatio = 0.5,
  emaAlpha = 0.5,
} = {}) {
  if (!isPositiveInteger(globalLimit)) throw new RangeError('globalLimit must be a positive integer');

  const members = new Map(); // key -> { id, ema }
  const churnEvents = [];    // { at, type, key }
  let cycle = 0;
  let lastReconcileAt = null;
  let plan = null;

  const pruneChurn = (t) => {
    while (churnEvents.length && t - churnEvents[0].at > churnWindowMs) churnEvents.shift();
  };

  const currentPeriodMs = (t) => {
    if (periodMs !== null) return periodMs;
    pruneChurn(t);
    const windowMinutes = churnWindowMs / 60_000;
    const changesPerMin = churnEvents.length / windowMinutes;
    return tunePeriodForChurn({
      changesPerMin,
      minMs: minPeriodMs,
      maxMs: maxPeriodMs,
      sensitivity: churnSensitivity,
    });
  };

  function register(id) {
    const key = String(id);
    if (!members.has(key)) {
      members.set(key, { id, ema: null });
      churnEvents.push({ at: now(), type: 'join', key });
    }
  }

  function unregister(id) {
    const key = String(id);
    if (members.delete(key)) churnEvents.push({ at: now(), type: 'leave', key });
  }

  function report(id, used, rejected = 0) {
    const key = String(id);
    if (!members.has(key)) register(id); // 能上报说明实例活着，自动纳入成员集
    const m = members.get(key);
    const usedNum = typeof used === 'number' && Number.isFinite(used) && used >= 0 ? used : 0;
    const rejNum = typeof rejected === 'number' && Number.isFinite(rejected) && rejected >= 0 ? rejected : 0;
    m.ema = ema(m.ema, usedNum + rejNum, emaAlpha);
  }

  function reconcile({ force = false } = {}) {
    const t = now();
    const period = currentPeriodMs(t);
    if (!force && plan !== null && lastReconcileAt !== null && t - lastReconcileAt < period) {
      return plan; // 周期内：同一份快照重算得到同一个计划对象
    }
    const ids = [...members.values()].map((m) => m.id);
    const reports = {};
    for (const m of members.values()) reports[m.id] = m.ema; // null = 尚无上报
    const next = reconcileQuotas({ globalLimit, members: ids, reports, floorRatio });
    next.cycle = ++cycle;
    next.at = t;
    next.periodMs = period;
    plan = next;
    lastReconcileAt = t;
    return plan;
  }

  return {
    register,
    unregister,
    report,
    reconcile,
    memberIds: () => [...members.keys()],
    periodMs: () => currentPeriodMs(now()),
    get plan() { return plan; },
    get cycle() { return cycle; },
  };
}

/**
 * 实例本地额度守卫：把分配到的整数 QPS 额度接到本地令牌桶
 * （capacity=突发额度，refillPerSec=额度速率），请求路径只查本地，无协调往返。
 * setQuota 接收协调者新一轮计划；协调者不可达时不调用即可，守卫继续按旧额度限流。
 */
export function createQuotaGuard({ quota, now = () => Date.now(), burst = quota, refillPerSec = quota } = {}) {
  if (!isPositiveInteger(quota)) throw new RangeError('quota must be a positive integer');
  let currentQuota = quota;
  let limiter = tokenBucket({ capacity: burst, refillPerSec, now });

  return {
    get quota() { return currentQuota; },
    setQuota(next, opts = {}) {
      if (!isPositiveInteger(next)) throw new RangeError('new quota must be a positive integer');
      currentQuota = next;
      const burst = opts.burst ?? next;
      const refillPerSec = opts.refillPerSec ?? next;
      limiter = tokenBucket({ capacity: burst, refillPerSec, now });
    },
    take(n = 1) { return limiter.take(n); },
    peek() { return limiter.peek(); },
  };
}

/** 启动引导：本地按服务发现的实例列表算出自己的均分额度并装上守卫（无协调者也能开工）。 */
export function createStartupGuard({ globalLimit, instanceIds, selfId, now = () => Date.now() } = {}) {
  const quota = startupQuota({ globalLimit, instanceIds, selfId });
  return createQuotaGuard({ quota, now });
}
