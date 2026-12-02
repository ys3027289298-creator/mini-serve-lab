
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SAFETY_FACTOR,
  THRESHOLD_MAX_TOLERANCE,
  compareFixedToAdaptive,
  exceedRate,
  meanObservedLatency,
  p99,
  percentile,
  planEndpointThreshold,
  planThresholds,
  relativeError,
  timeoutMsFor,
  withinTolerance,
} from '../src/policy.mjs';

test('百分位：经验分布线性插值', () => {
  assert.equal(percentile([10, 20, 30, 40, 50], 0), 10);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 1), 50);
  assert.ok(Math.abs(percentile([10, 20, 30, 40, 50], 0.99) - 49.6) < 1e-9);
});

test('百分位不依赖输入顺序', () => {
  const a = [30, 10, 50, 20, 40];
  const b = [10, 20, 30, 40, 50];
  assert.equal(percentile(a, 0.99), percentile(b, 0.99));
});

test('空样本与非法 q 抛错', () => {
  assert.throws(() => percentile([], 0.99), RangeError);
  assert.throws(() => percentile([1, 2, 3], -0.1), RangeError);
  assert.throws(() => percentile([1, 2, 3], 1.1), RangeError);
});

test('p99 就是 0.99 分位', () => {
  const xs = Array.from({ length: 100 }, (_, i) => i);
  assert.equal(p99(xs), percentile(xs, 0.99));
});

test('阈值 = p99 × 安全系数，默认 1.5', () => {
  const xs = Array.from({ length: 100 }, (_, i) => i);
  const p = p99(xs);
  assert.equal(timeoutMsFor(p, { roundToMs: 1 }), Math.ceil(p * DEFAULT_SAFETY_FACTOR));
});

test('阈值按 roundToMs 向上取整', () => {
  // p99=100 -> 精确 150 -> 取整到 50 仍 150；p99=101 -> 151.5 -> 取整到 10 => 160
  assert.equal(timeoutMsFor(100, { roundToMs: 50 }), 150);
  assert.equal(timeoutMsFor(101, { roundToMs: 10 }), 160);
});

test('取整误差超过两成直接拒绝', () => {
  // p99=1 -> 精确 1.5 -> 取整到 1000 => 1000，误差 66567%
  assert.throws(() => timeoutMsFor(1, { roundToMs: 1000 }), /两成/);
});

test('非法参数抛错', () => {
  assert.throws(() => timeoutMsFor(0), RangeError);
  assert.throws(() => timeoutMsFor(100, { safetyFactor: 0 }), RangeError);
  assert.throws(() => timeoutMsFor(100, { roundToMs: 0 }), RangeError);
});

test('相对误差与两成判定', () => {
  assert.ok(Math.abs(relativeError(110, 100) - 0.1) < 1e-9);
  assert.equal(withinTolerance(110, 100), true);
  assert.equal(withinTolerance(121, 100), false);
  assert.equal(withinTolerance(80, 100), true);   // 恰好两成，算在界内
  assert.equal(withinTolerance(79, 100), false);
  assert.ok(relativeError(1, 0) === Infinity);
});

test('planEndpointThreshold 给出 p99、阈值与误差', () => {
  const samples = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
  const plan = planEndpointThreshold('x', samples, { roundToMs: 1 });
  assert.equal(plan.samples, 100);
  assert.ok(Math.abs(plan.p99Ms - 99.01) < 1e-9);
  assert.equal(plan.thresholdMs, Math.ceil(99.01 * 1.5));
  assert.ok(plan.relativeError <= THRESHOLD_MAX_TOLERANCE);
});

test('每个接口独立定阈值，相同输入结果确定', () => {
  const samples = {
    fast: [1, 2, 3, 4, 5],
    slow: [300, 400, 500, 600, 700],
  };
  const a = planThresholds(samples, { roundToMs: 1 });
  const b = planThresholds(samples, { roundToMs: 1 });
  assert.deepEqual(a, b);
  assert.ok(a.slow.thresholdMs > a.fast.thresholdMs);
});

test('超阈值率：边界用 > 不算超时', () => {
  assert.equal(exceedRate([1, 2, 3, 4], 3), 0.25);
  assert.equal(exceedRate([5, 5, 5], 5), 0);
});

test('平均耗时按阈值截断：超时只暴露到阈值', () => {
  assert.equal(meanObservedLatency([2, 4, 100], 5), (2 + 4 + 5) / 3);
  // 放宽阈值会把长调用计入，平均值必然变大
  assert.ok(meanObservedLatency([2, 4, 100], 10) > meanObservedLatency([2, 4, 100], 5));
});

test('固定阈值 vs 每接口：慢接口被固定阈值大量误判', () => {
  // 慢接口 2% 的样本落在 3200ms：p99 就是 3200，自适应阈值 p99×1.5≈4800 不误判；
  // 固定 3000 会把这 2% 全判成超时
  const slow = Array.from({ length: 1000 }, (_, i) => (i >= 980 ? 3200 : 100));
  const fast = Array.from({ length: 1000 }, () => 20);
  const cmp = compareFixedToAdaptive({ slow, fast }, { fixedMs: 3000, roundToMs: 1 });
  const slowRow = cmp.endpoints.find((r) => r.name === 'slow');
  assert.ok(slowRow.fixedTimeoutRate > slowRow.adaptiveTimeoutRate);
  assert.equal(slowRow.fixedTimeoutRate, 0.02);
  assert.equal(slowRow.adaptiveTimeoutRate, 0);
  assert.equal(cmp.overall.fixedTimeoutRate > cmp.overall.adaptiveTimeoutRate, true);
});

test('固定阈值对快接口白等：自适应阈值越紧，平均耗时越低', () => {
  const fast = Array.from({ length: 1000 }, () => 20);
  const cmp = compareFixedToAdaptive({ fast }, { fixedMs: 3000, roundToMs: 1 });
  const row = cmp.endpoints[0];
  const fixedMean = meanObservedLatency(fast, 3000);
  const adaptiveMean = meanObservedLatency(fast, row.thresholdMs);
  assert.equal(Math.abs(fixedMean - adaptiveMean) < 1e-9, true); // 快接口都没超时，均值相同
  assert.ok(row.thresholdMs < 3000);
});
