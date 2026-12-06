
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, createRefresher, headersFor, mustRevalidate } from '../src/stale.mjs';

test('新内容', () => {
  assert.equal(decide(100).state, 'fresh');
});
test('陈旧但可服务', () => {
  assert.equal(decide(120000).state, 'stale');
});
test('过期不可服务', () => {
  assert.equal(decide(999999).state, 'expired');
});
test('过期不能服务', () => {
  assert.equal(decide(999999).canServe, false);
});
test('同一份只刷新一次', () => {
  const r = createRefresher();
  assert.equal(r.shouldRefresh('k'), true);
  assert.equal(r.shouldRefresh('k'), false);
});
test('完成后可再刷新', () => {
  const r = createRefresher();
  r.shouldRefresh('k');
  r.done('k');
  assert.equal(r.shouldRefresh('k'), true);
});
test('陈旧响应带警告头', () => {
  assert.ok(headersFor('stale', 100).warning);
});
test('陈旧响应带 age', () => {
  assert.equal(headersFor('stale', 100).age, '100');
});
test('新内容无警告头', () => {
  assert.deepEqual(headersFor('fresh', 0), {});
});
test('支付路径必须回源', () => {
  assert.equal(mustRevalidate('/pay/confirm'), true);
});
test('普通路径可以陈旧', () => {
  assert.equal(mustRevalidate('/article/1'), false);
});
