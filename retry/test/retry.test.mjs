
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoff, isRetryable, retry } from '../src/retry.mjs';

const noSleep = async () => {};

test('退避指数增长', () => {
  assert.deepEqual([0,1,2].map((i) => backoff(i, { base: 100, factor: 2 })), [100, 200, 400]);
});
test('退避封顶', () => {
  assert.equal(backoff(10, { base: 100, cap: 500 }), 500);
});
test('attempt 非法抛错', () => {
  assert.throws(() => backoff(-1), RangeError);
});
test('抖动落在 ±jitter 区间内', () => {
  // attempt 3 -> 100 * 2^3 = 800, jitter 0.5 -> [400, 1200]
  for (let i = 0; i < 50; i++) {
    const v = backoff(3, { base: 100, jitter: 0.5 });
    assert.ok(v >= 400 && v <= 1200, `越界: ${v}`);
  }
});
test('抖动为 0 时结果确定', () => {
  assert.equal(backoff(3, { base: 100, jitter: 0 }), 800);
});
test('5xx 可重试', () => {
  assert.equal(isRetryable({ status: 503 }), true);
});
test('429 可重试', () => {
  assert.equal(isRetryable({ status: 429 }), true);
});
test('400 不可重试', () => {
  assert.equal(isRetryable({ status: 400 }), false);
});
test('显式标记优先', () => {
  assert.equal(isRetryable({ status: 200, retryable: true }), true);
  assert.equal(isRetryable({ status: 500, retryable: false }), false);
});
test('失败一次后成功', async () => {
  let n = 0;
  const r = await retry(async () => { if (++n < 2) throw Object.assign(new Error('x'), { status: 503 }); return 'ok'; }, { sleep: noSleep });
  assert.equal(r, 'ok');
  assert.equal(n, 2);
});
test('用尽次数后抛出', async () => {
  await assert.rejects(() => retry(async () => { throw Object.assign(new Error('x'), { status: 503 }); }, { attempts: 3, sleep: noSleep }));
});
test('不可重试的错误立即抛', async () => {
  let n = 0;
  await assert.rejects(() => retry(async () => { n++; throw Object.assign(new Error('bad'), { status: 400 }); }, { sleep: noSleep }));
  assert.equal(n, 1);
});
