
// 重试策略：三个可调数（超时阈值、退避基数、重试次数上限）
// 阈值按接口 p99 × 安全系数（复用 timeout/policy 的公式），退避基数取下游
// 恢复所需的典型时间，次数上限由总预算与策略上限共同决定。
import { p99, timeoutMsFor } from '../../timeout/src/policy.mjs';
import { createSeededRandom, DEFAULT_POLICY, relError, simulateRetries } from './retry.mjs';

export const SAFETY_FACTOR = 1.5;       // 阈值 = p99 × 1.5
export const JITTER_RATIO = 0.5;        // 抖动覆盖基数的上下各一半
export const DEFAULT_FACTOR = 2;
export const DEFAULT_CAP_MS = 4000;
export const DEFAULT_RETRY_COUNT = 3;
export const POLICY_TOLERANCE = 0.2;    // 三个结论的误差上限：两成

// 由接口耗时样本直接算出该接口的超时阈值。
export function thresholdForSamples(samples, {
  safetyFactor = SAFETY_FACTOR,
  roundToMs = 1,
  maxRelativeError = POLICY_TOLERANCE,
} = {}) {
  if (!samples || samples.length === 0) throw new RangeError('samples 不能为空');
  const p99Ms = p99(samples);
  const exactMs = p99Ms * safetyFactor;
  const timeoutMs = timeoutMsFor(p99Ms, { safetyFactor, roundToMs, maxRelativeError });
  return { p99Ms, exactMs, timeoutMs, relativeError: relError(timeoutMs, exactMs) };
}

// 最坏情况重试总耗时：每次尝试都撞满超时，退避取抖动上界。
export function worstCaseRetryBudget(policy) {
  const p = { ...DEFAULT_POLICY, ...policy };
  if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) throw new RangeError('maxAttempts 必须是正整数');
  let total = p.maxAttempts * p.timeoutMs;
  for (let i = 0; i < p.maxAttempts - 1; i++) {
    const raw = Math.min(p.capMs, p.baseMs * Math.pow(p.factor, i));
    total += raw * (1 + p.jitterRatio);
  }
  return total;
}

// 三个数一次定完。budgetMs 是整条调用链允许的耗时上限：
// 次数上限取「预算能容纳的次数」与「策略硬上限」的较小值。
export function planRetryPolicy({
  p99Ms,
  recoveryMs,
  budgetMs = null,
  maxAttempts = null,
  safetyFactor = SAFETY_FACTOR,
  roundToMs = 1,
  factor = DEFAULT_FACTOR,
  jitterRatio = JITTER_RATIO,
  capMs = DEFAULT_CAP_MS,
} = {}) {
  if (!Number.isFinite(p99Ms) || p99Ms <= 0) throw new RangeError('p99Ms 必须是正数');
  if (!Number.isFinite(recoveryMs) || recoveryMs <= 0) throw new RangeError('recoveryMs 必须是正数');
  if (!Number.isFinite(factor) || factor < 1) throw new RangeError('factor 必须 >= 1');
  if (!(jitterRatio >= 0 && jitterRatio <= 1)) throw new RangeError('jitterRatio 必须在 [0, 1] 内');
  if (!Number.isFinite(capMs) || capMs <= 0) throw new RangeError('capMs 必须是正数');

  const timeoutMs = timeoutMsFor(p99Ms, { safetyFactor, roundToMs, maxRelativeError: POLICY_TOLERANCE });
  const baseMs = Math.round(recoveryMs);
  if (baseMs <= 0) throw new RangeError('recoveryMs 四舍五入后必须为正');

  let attempts = maxAttempts;
  if (attempts === null) {
    if (budgetMs === null) {
      attempts = DEFAULT_RETRY_COUNT;
    } else {
      if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new RangeError('budgetMs 必须是正数');
      attempts = Math.min(DEFAULT_RETRY_COUNT, Math.max(1, Math.floor(budgetMs / timeoutMs)));
    }
  }
  if (!Number.isInteger(attempts) || attempts < 1) throw new RangeError('maxAttempts 必须是正整数');

  const policy = {
    timeoutMs,
    timeoutExactMs: p99Ms * safetyFactor,
    baseMs,
    factor,
    jitterRatio,
    capMs,
    maxAttempts: attempts,
    budgetMs: budgetMs === null ? null : budgetMs,
  };
  policy.worstCaseMs = worstCaseRetryBudget(policy);
  return policy;
}

// 三个结论是否都在两成误差内。返回逐项误差，任一超限就抛。
export function assertThreeNumbers(plan, reference, tolerance = POLICY_TOLERANCE) {
  const checked = ['timeoutMs', 'baseMs', 'maxAttempts'];
  const errors = {};
  for (const key of checked) {
    if (reference[key] === undefined) throw new TypeError(`reference 缺少 ${key}`);
    const err = relError(plan[key], reference[key]);
    errors[key] = err;
    if (!(err <= tolerance)) {
      throw new RangeError(`${key} ${plan[key]} 相对参考值 ${reference[key]} 误差 ${(err * 100).toFixed(2)}% 超过两成`);
    }
  }
  return errors;
}

// 重放同一串下游抖动：同一个种子跑两次，结果必须逐位相同。
// 「同一串抖动」直接以失败序列给出，重试次数只取决于序列与 maxAttempts，
// 因此即便换种子，重试次数也应该一致；换种子只改变 delays。
export function replayRetryTrace({ failures, policy, seed, seeds = null }) {
  const run = (s) => simulateRetries({ failures, policy, rand: createSeededRandom(s) });
  const a = run(seed);
  const b = run(seed);
  const otherSeeds = (seeds ?? [seed + 1, seed + 2]).map((s) => run(s));
  return {
    deterministic:
      a.attempts === b.attempts &&
      JSON.stringify(a.delays) === JSON.stringify(b.delays) &&
      a.recovered === b.recovered,
    attemptsStableAcrossSeeds: otherSeeds.every((r) => r.attempts === a.attempts),
    attempts: a.attempts,
    delays: a.delays,
    recovered: a.recovered,
    seeds: [seed, ...(seeds ?? [seed + 1, seed + 2])].map((s) => ({
      seed: s,
      attempts: run(s).attempts,
      delays: run(s).delays,
    })),
  };
}

// 对照两种重试位置：调用方内部重试 vs 网关统一重试。
// 各算一次重试成功率与重复请求数，按这两项排序挑一个。
export function compareRetryPlacements(trials) {
  if (!Array.isArray(trials) || trials.length === 0) throw new RangeError('trials 不能为空');
  const rows = [];
  for (const placement of ['caller', 'gateway']) {
    const records = trials.filter((t) => t.placement === placement);
    if (records.length === 0) continue;
    let needRetry = 0;
    let saved = 0;
    let duplicates = 0;
    let totalCalls = 0;
    for (const r of records) {
      totalCalls += r.attempts;
      if (r.attempts > 1) {
        needRetry++;
        if (r.ok) saved++;
        duplicates += r.attempts - 1;
      }
    }
    rows.push({
      placement,
      trials: records.length,
      retrySuccessRate: needRetry === 0 ? 1 : saved / needRetry,
      duplicateRequests: duplicates,
      callsPerTrial: totalCalls / records.length,
    });
  }
  // 排序：重试成功率高的优先，其次重复请求少的优先
  rows.sort((a, b) => b.retrySuccessRate - a.retrySuccessRate || a.duplicateRequests - b.duplicateRequests);
  return { winner: rows.length ? rows[0].placement : null, rows };
}
