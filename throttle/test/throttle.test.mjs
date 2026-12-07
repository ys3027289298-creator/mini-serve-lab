
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBucket, userKey, allowBurst, rejectResponse } from '../src/throttle.mjs';

test('初始有突发额度', () => {
  let t = 0;
  const b = createBucket({ rate: 1, burst: 5, now: () => t });
  assert.equal(b.take('u').ok, true);
});
test('用完之后拒绝', () => {
  let t = 0;
  const b = createBucket({ rate: 1, burst: 1, now: () => t });
  b.take('u');
  assert.equal(b.take('u').ok, false);
});
test('随时间补充令牌', () => {
  let t = 0;
  const b = createBucket({ rate: 10, burst: 1, now: () => t });
  b.take('u');
  t = 1000;
  assert.equal(b.take('u').ok, true);
});
test('拒绝时给出重试时间', () => {
  let t = 0;
  const b = createBucket({ rate: 1, burst: 1, now: () => t });
  b.take('u');
  assert.ok(b.take('u').retryAfterMs > 0);
});
test('不同键互不影响', () => {
  let t = 0;
  const b = createBucket({ rate: 1, burst: 1, now: () => t });
  b.take('a');
  assert.equal(b.take('b').ok, true);
});
test('令牌不超过突发上限', () => {
  let t = 0;
  const b = createBucket({ rate: 100, burst: 2, now: () => t });
  b.take('u');
  t = 100000;
  const r = b.take('u');
  assert.ok(r.left <= 2);
});
test('键优先用用户标识', () => {
  assert.equal(userKey({ userId: 'u1', ip: '1.1.1.1' }), 'u1');
});
test('没有用户标识用地址', () => {
  assert.equal(userKey({ ip: '1.1.1.1' }), '1.1.1.1');
});
test('都没有用匿名', () => {
  assert.equal(userKey({}), 'anon');
});
test('突发内放行', () => {
  let t = 0;
  assert.equal(allowBurst(createBucket({ rate: 1, burst: 3, now: () => t }), 'u').ok, true);
});
test('拒绝返回 429', () => {
  assert.equal(rejectResponse({ retryAfterMs: 2000 }).status, 429);
});
test('重试头按秒取整', () => {
  assert.equal(rejectResponse({ retryAfterMs: 2000 }).headers['retry-after'], '2');
});
