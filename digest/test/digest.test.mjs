
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, fresh, createNonceStore, verifyOrder } from '../src/digest.mjs';

test('规范串含方法与路径', () => {
  const s = canonical('post', '/a', {}, '');
  assert.ok(s.startsWith('POST\n/a'));
});
test('查询参数排序', () => {
  const s = canonical('GET', '/a', { b: 2, a: 1 }, '');
  assert.ok(s.indexOf('a=1') < s.indexOf('b=2'));
});
test('空查询为空串', () => {
  assert.equal(canonical('GET', '/a', {}, ''), 'GET\n/a\n\n');
});
test('路径与体原样保留', () => {
  assert.ok(canonical('GET', '/x/y', {}, 'body').includes('/x/y'));
});
test('时间窗内通过', () => {
  assert.equal(fresh(0, 1000, { windowMs: 5000 }).ok, true);
});
test('太旧拒绝', () => {
  assert.equal(fresh(0, 9000, { windowMs: 5000 }).reason, 'too_old');
});
test('太新拒绝', () => {
  assert.equal(fresh(9000, 0, { windowMs: 5000 }).reason, 'too_new');
});
test('首次 nonce 通过', () => {
  assert.equal(createNonceStore().use('n1', 0).ok, true);
});
test('重复 nonce 拒绝', () => {
  const s = createNonceStore();
  s.use('n1', 0);
  assert.equal(s.use('n1', 100).reason, 'replay');
});
test('过期后 nonce 可复用', () => {
  const s = createNonceStore({ ttlMs: 1000 });
  s.use('n1', 0);
  assert.equal(s.use('n1', 2000).ok, true);
});
test('清理过期条目', () => {
  const s = createNonceStore({ ttlMs: 1000 });
  s.use('n1', 0); s.use('n2', 500);
  assert.equal(s.sweep(2000), 2);
});
test('解析密钥版本', () => {
  assert.equal(verifyOrder('v2:abc').version, 2);
});
test('无版本视为旧版', () => {
  assert.equal(verifyOrder('abc').version, 0);
});
test('版本前缀被剥掉', () => {
  assert.equal(verifyOrder('v3:xyz').body, 'xyz');
});
