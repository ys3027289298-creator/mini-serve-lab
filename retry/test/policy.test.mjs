
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  POLICY_TOLERANCE,
  SAFETY_FACTOR,
  assertThreeNumbers,
  compareRetryPlacements,
  planRetryPolicy,
  replayRetryTrace,
  thresholdForSamples,
  worstCaseRetryBudget,
} from '../src/policy.mjs';

test('阈值由样本 p99 × 1.5 定', () => {
  const samples = Array.from({ length: 1000 }, (_, i) => (i === 999 ? 3200 : 100));
  const t = thresholdForSamples(samples, { roundToMs: 1 });
  assert.ok(Math.abs(t.timeoutMs - t.p99Ms * SAFETY_FACTOR) <= 1);
  assert.ok(t.relativeError <= POLICY_TOLERANCE);
});

test('planRetryPolicy 三个数：阈值、基数、次数', () => {
  const p = planRetryPolicy({ p99Ms: 3200, recoveryMs: 1200, budgetMs: 20_000 });
  assert.equal(p.timeoutMs, 4800);
  assert.equal(p.baseMs, 1200);
  assert.equal(p.maxAttempts, 3);
  assert.ok(p.worstCaseMs > 0);
});

test('次数上限受预算约束', () => {
  const p = planRetryPolicy({ p99Ms: 5000, recoveryMs: 1000, budgetMs: 5000 });
  // 预算 5000 只能容纳 1 次超时
  assert.equal(p.maxAttempts, 1);
});

test('显式 maxAttempts 优先于预算', () => {
  const p = planRetryPolicy({ p99Ms: 1000, recoveryMs: 500, maxAttempts: 5 });
  assert.equal(p.maxAttempts, 5);
});

test('三个数误差都在两成内', () => {
  const p = planRetryPolicy({ p99Ms: 3200, recoveryMs: 1200, budgetMs: 20_000 });
  const errs = assertThreeNumbers(p, { timeoutMs: 4800, baseMs: 1200, maxAttempts: 3 });
  for (const k of Object.keys(errs)) assert.ok(errs[k] <= POLICY_TOLERANCE, `${k} 误差 ${errs[k]}`);
});

test('误差超过两成拒绝', () => {
  const p = planRetryPolicy({ p99Ms: 3200, recoveryMs: 1200, budgetMs: 20_000 });
  assert.throws(() => assertThreeNumbers(p, { timeoutMs: 7000, baseMs: 1200, maxAttempts: 3 }), /两成/);
});

test('最坏总耗时 = 每次全超时 + 退避上界之和', () => {
  const p = planRetryPolicy({ p99Ms: 1000, recoveryMs: 1000, maxAttempts: 3 });
  // 3 × 1500 + (1000×1.5 + 2000×1.5)
  assert.equal(worstCaseRetryBudget(p), 4500 + 1500 + 3000);
});

test('重放同一串抖动：两次逐位相同', () => {
  const policy = { baseMs: 1200, factor: 2, capMs: 4000, jitterRatio: 0.5, maxAttempts: 4 };
  const r = replayRetryTrace({ failures: [true, true, true, false], policy, seed: 42 });
  assert.equal(r.deterministic, true);
  assert.equal(r.attempts, 4);
  assert.equal(r.attemptsStableAcrossSeeds, true);
});

test('重放换种子后次数仍一致（验收条件）', () => {
  const policy = { baseMs: 1200, factor: 2, capMs: 4000, jitterRatio: 0.5, maxAttempts: 4 };
  const r1 = replayRetryTrace({ failures: [true, true, true, false], policy, seed: 1 });
  const r2 = replayRetryTrace({ failures: [true, true, true, false], policy, seed: 7 });
  assert.equal(r1.attempts, r2.attempts);
});

test('非法参数抛错', () => {
  assert.throws(() => planRetryPolicy({ p99Ms: 0, recoveryMs: 1000 }), RangeError);
  assert.throws(() => planRetryPolicy({ p99Ms: 100, recoveryMs: 0 }), RangeError);
  assert.throws(() => planRetryPolicy({ p99Ms: 100, recoveryMs: 100, budgetMs: -1 }), RangeError);
  assert.throws(() => planRetryPolicy({ p99Ms: 100, recoveryMs: 100, maxAttempts: 0 }), RangeError);
});

test('两种重试位置对照：成功率与重复请求数排序', () => {
  const trials = [
    { placement: 'caller', attempts: 2, ok: true },
    { placement: 'caller', attempts: 1, ok: true },  // 写请求不重试
    { placement: 'gateway', attempts: 3, ok: true },
    { placement: 'gateway', attempts: 3, ok: true },
  ];
  const cmp = compareRetryPlacements(trials);
  assert.equal(cmp.rows.length, 2);
  const caller = cmp.rows.find((r) => r.placement === 'caller');
  const gateway = cmp.rows.find((r) => r.placement === 'gateway');
  assert.equal(caller.retrySuccessRate, 1);
  assert.equal(gateway.retrySuccessRate, 1);
  // 两者成功率相同，重复请求数决胜：caller 更少
  assert.ok(caller.duplicateRequests < gateway.duplicateRequests);
  assert.equal(cmp.winner, 'caller');
});

test('对照：成功率优先于重复请求数', () => {
  const trials = [
    // caller 重复少但救不回
    { placement: 'caller', attempts: 2, ok: false },
    { placement: 'caller', attempts: 1, ok: true },
    // gateway 重复多但全部救回
    { placement: 'gateway', attempts: 3, ok: true },
    { placement: 'gateway', attempts: 3, ok: true },
  ];
  const cmp = compareRetryPlacements(trials);
  assert.equal(cmp.rows[0].placement, 'gateway');
  assert.equal(cmp.winner, 'gateway');
});

test('只有一种位置时仍能排序', () => {
  const cmp = compareRetryPlacements([{ placement: 'caller', attempts: 2, ok: true }]);
  assert.equal(cmp.winner, 'caller');
  assert.equal(cmp.rows.length, 1);
});

test('空 trials 抛错', () => {
  assert.throws(() => compareRetryPlacements([]), RangeError);
});
