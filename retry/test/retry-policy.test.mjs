
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoff, baseFromRecovery, canRetry, createSeededRandom, retry, simulateAgainstWave, simulateRetries } from '../src/retry.mjs';

const noSleep = async () => {};

test('非幂等方法重试被拒绝', async () => {
  let n = 0;
  await assert.rejects(
    () => retry(async () => { n++; throw Object.assign(new Error('timeout'), { status: 504 }); }, { sleep: noSleep, isMethodIdempotent: () => false }),
    /timeout/,
  );
  assert.equal(n, 1);
});

test('幂等方法照常重试', async () => {
  let n = 0;
  const r = await retry(async () => {
    if (++n < 2) throw Object.assign(new Error('x'), { status: 503 });
    return 'ok';
  }, { sleep: noSleep });
  assert.equal(r, 'ok');
  assert.equal(n, 2);
});

test('canRetry：网络类可重试，非幂等无键拒绝', () => {
  const err = Object.assign(new Error('timeout'), { status: 504 });
  assert.deepEqual(canRetry(err, { idempotent: false }), { ok: false, reason: 'unsafe_non_idempotent' });
  assert.deepEqual(canRetry(err, { idempotent: false, idempotencyKey: 'k' }), { ok: true, reason: 'idempotency_key' });
  assert.deepEqual(canRetry(err, { idempotent: true }), { ok: true, reason: 'idempotent' });
  assert.deepEqual(canRetry(Object.assign(new Error('bad'), { status: 400 }), { idempotent: true }), { ok: false, reason: 'not_retryable' });
});

test('抖动随机源可注入：同一 rand 结果确定', () => {
  // attempt 2 -> 100 * 2^2 = 400；jitter 0.5 -> [0.5×400, 1.5×400]
  const rand = () => 0.5;
  assert.equal(backoff(2, { base: 100, jitter: 0.5, rand }), 400);
  assert.equal(backoff(2, { base: 100, jitter: 0.5, rand: () => 0 }), 200);
  assert.equal(backoff(2, { base: 100, jitter: 0.5, rand: () => 1 }), 600);
});

test('种子随机可复现', () => {
  const a = createSeededRandom(42);
  const b = createSeededRandom(42);
  const seqA = [a(), a(), a()];
  const seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  assert.ok(seqA.every((v) => v >= 0 && v < 1));
});

test('种子 0 也能产生非退化序列', () => {
  const r = createSeededRandom(0);
  const seq = [r(), r(), r()];
  assert.ok(seq.every((v) => v >= 0 && v < 1));
  assert.ok(new Set(seq).size > 1);
});

test('不同种子序列不同', () => {
  const a = [1, 2, 3].map(() => createSeededRandom(1)());
  const b = [1, 2, 3].map(() => createSeededRandom(2)());
  assert.notDeepEqual(a, b);
});

test('立即重试撞在同一波抖动：全部失败', () => {
  const r = simulateAgainstWave({
    waveMs: 1500,
    policy: { baseMs: 0, maxAttempts: 5, jitterRatio: 0 },
    rand: createSeededRandom(1),
  });
  assert.equal(r.recovered, false);
  assert.equal(r.attempts, 5);
  assert.deepEqual(r.delays, [0, 0, 0, 0]);
});

test('指数退避+抖动把调用推出抖动窗口', () => {
  const r = simulateAgainstWave({
    waveMs: 1200,
    policy: { baseMs: 1200, factor: 2, capMs: 4000, jitterRatio: 0.5, maxAttempts: 5 },
    rand: createSeededRandom(42),
  });
  assert.equal(r.recovered, true);
  assert.equal(r.attempts, 2);
  assert.ok(r.delays[0] >= 1200 * 0.5);
});

test('抖动范围覆盖基数的上下各一半', () => {
  for (let i = 0; i < 200; i++) {
    const v = backoff(0, { base: 1000, jitter: 0.5 });
    assert.ok(v >= 500 && v <= 1500, `越界: ${v}`);
  }
});

test('同一串抖动重放两次，重试次数一致', () => {
  const failures = [true, true, true, false];
  const policy = { baseMs: 1200, maxAttempts: 5, jitterRatio: 0.5 };
  const a = simulateRetries({ failures, policy, rand: createSeededRandom(42) });
  const b = simulateRetries({ failures, policy, rand: createSeededRandom(42) });
  assert.equal(a.attempts, b.attempts);
  assert.equal(a.recovered, b.recovered);
  assert.deepEqual(a.delays, b.delays);
});

test('重试次数与抖动随机源无关', () => {
  const failures = [true, true, true, false];
  const policy = { baseMs: 1200, maxAttempts: 5, jitterRatio: 0.5 };
  const seeds = [1, 2, 3, 99];
  const outcomes = seeds.map((s) => simulateRetries({ failures, policy, rand: createSeededRandom(s) }).attempts);
  assert.deepEqual(outcomes, [4, 4, 4, 4]);
});

test('失败序列短于上限时按序列结束', () => {
  const r = simulateRetries({ failures: [true, false], policy: { maxAttempts: 5 }, rand: () => 0.5 });
  assert.equal(r.attempts, 2);
  assert.equal(r.recovered, true);
});

test('全部失败则用尽上限', () => {
  const r = simulateRetries({ failures: [true, true, true], policy: { maxAttempts: 3 }, rand: () => 0.5 });
  assert.equal(r.attempts, 3);
  assert.equal(r.recovered, false);
});

test('simulateRetries 非法参数抛错', () => {
  assert.throws(() => simulateRetries({ failures: [], policy: {} }), RangeError);
  assert.throws(() => simulateRetries({ failures: [true], policy: { maxAttempts: 0 } }), RangeError);
});

test('baseFromRecovery：基数由下游恢复时间定', () => {
  assert.equal(baseFromRecovery(1200), 1200);
  assert.throws(() => baseFromRecovery(0), RangeError);
  assert.throws(() => baseFromRecovery(100, { jitterRatio: 1.5 }), RangeError);
});
