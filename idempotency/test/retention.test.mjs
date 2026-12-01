
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  retryCycleBound,
  retryArrivalWindow,
  planRetention,
  ORDER_CLIENT_POLICY,
  ORDER_RETENTION,
  RETENTION_MAX_TOLERANCE,
} from '../src/retention.mjs';

test('题目公式：保留窗口下界 = 超时阈值 + 退避基数', () => {
  assert.equal(retryCycleBound({ timeoutMs: 3000, backoffBaseMs: 1000 }), 4000);
  assert.equal(retryCycleBound({ timeoutMs: 500, backoffBaseMs: 200 }), 700);
});

test('canonical 策略：τ=3000 b=1000 -> 窗口 4000 -> TTL 4400，误差 10% <= 两成', () => {
  assert.deepEqual(
    { timeoutMs: ORDER_CLIENT_POLICY.timeoutMs, backoffBaseMs: ORDER_CLIENT_POLICY.backoffBaseMs },
    { timeoutMs: 3000, backoffBaseMs: 1000 },
  );
  assert.equal(ORDER_RETENTION.lowerBoundMs, 4000);
  assert.equal(ORDER_RETENTION.requiredWindowMs, 4000);
  assert.equal(ORDER_RETENTION.ttlMs, 4400);
  assert.ok(ORDER_RETENTION.ttlMs >= ORDER_RETENTION.requiredWindowMs);
  const error = Math.abs(ORDER_RETENTION.ttlMs - 4000) / 4000;
  assert.ok(error <= RETENTION_MAX_TOLERANCE, `保留时长误差 ${error} 超过两成`);
  assert.equal(ORDER_RETENTION.withinTolerance, true);
});

test('取整本身也不得把误差推过两成', () => {
  // W=3333, margin=0 -> ceil(3333/100)*100 = 3400，误差 2.01%
  const p = planRetention({ timeoutMs: 3000, backoffBaseMs: 333, attempts: 2, factor: 1, margin: 0, roundToMs: 100 });
  assert.equal(p.requiredWindowMs, 3333);
  assert.equal(p.ttlMs, 3400);
  assert.ok(p.toleranceError <= 0.2);
});

test('margin 超过两成直接拒绝', () => {
  assert.throws(() => planRetention({ ...ORDER_CLIENT_POLICY, margin: 0.21 }), /两成/);
  assert.throws(() => planRetention({ ...ORDER_CLIENT_POLICY, margin: -0.1 }), /margin/);
});

test('多 attempt 指数退避：重试到达窗口按序列累加（3 次尝试 = 9000ms）', () => {
  // 第 1 次重试到达: 3000(超时) + backoff(0,base=1000)=1000 -> 4000
  // 第 2 次重试到达: 再加 3000 + backoff(1,base=1000,factor=2)=2000 -> 9000
  assert.equal(
    retryArrivalWindow({ timeoutMs: 3000, attempts: 3, base: 1000, factor: 2 }),
    9000,
  );
  const p = planRetention({
    timeoutMs: 3000,
    backoffBaseMs: 1000,
    attempts: 3,
    factor: 2,
    margin: 0.1,
    roundToMs: 100,
  });
  assert.equal(p.requiredWindowMs, 9000);
  assert.equal(p.ttlMs, 9900); // 9000*1.1 向上取整到 100
  assert.ok(p.toleranceError <= RETENTION_MAX_TOLERANCE);
});

test('抖动按正向上界计入窗口', () => {
  const base = retryArrivalWindow({ timeoutMs: 1000, attempts: 2, base: 1000, factor: 1, jitter: 0 });
  const jittered = retryArrivalWindow({ timeoutMs: 1000, attempts: 2, base: 1000, factor: 1, jitter: 0.5 });
  assert.equal(base, 2000); // 1000 + backoff(0)=1000
  assert.equal(jittered, 2500); // 1000 + round(1000*1.5)
});

test('非法参数抛 RangeError', () => {
  assert.throws(() => retryCycleBound({ timeoutMs: 0, backoffBaseMs: 1 }), RangeError);
  assert.throws(() => retryCycleBound({ timeoutMs: 10, backoffBaseMs: -1 }), RangeError);
  assert.throws(() => planRetention({ ...ORDER_CLIENT_POLICY, timeoutMs: -5 }), RangeError);
  assert.throws(() => retryArrivalWindow({ timeoutMs: 10, attempts: 0 }), RangeError);
});
