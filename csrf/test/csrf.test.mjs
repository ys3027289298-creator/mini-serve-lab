
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createToken, doubleSubmit, checkOrigin, needsProtection, isExempt } from '../src/csrf.mjs';

// 用真正区分内容的桩，只看长度的话 u1 和 u2 会碰
const h = (s) => {
  let x = 0;
  for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) >>> 0;
  return 'h' + x.toString(16);
};
test('令牌由 seed 决定', () => {
  assert.equal(createToken(h, 'u1'), createToken(h, 'u1'));
});
test('不同 seed 不同令牌', () => {
  assert.notEqual(createToken(h, 'u1'), createToken(h, 'u2'));
});
test('双提交一致通过', () => {
  assert.equal(doubleSubmit('abc', 'abc').ok, true);
});
test('缺失拒绝', () => {
  assert.equal(doubleSubmit(null, 'abc').reason, 'missing');
});
test('长度不同直接拒', () => {
  assert.equal(doubleSubmit('ab', 'abc').reason, 'mismatch');
});
test('内容不同拒绝', () => {
  assert.equal(doubleSubmit('abc', 'abd').reason, 'mismatch');
});
test('同源放行', () => {
  assert.equal(checkOrigin('https://a.com/x', 'a.com').ok, true);
});
test('跨源拒绝', () => {
  assert.equal(checkOrigin('https://b.com', 'a.com').reason, 'cross_origin');
});
test('无来源默认拒绝', () => {
  assert.equal(checkOrigin(null, 'a.com').reason, 'no_origin');
});
test('允许无来源时放行', () => {
  assert.equal(checkOrigin(null, 'a.com', { allowMissing: true }).ok, true);
});
test('读方法不需要保护', () => {
  assert.equal(needsProtection('GET'), false);
});
test('写方法需要保护', () => {
  assert.equal(needsProtection('POST'), true);
});
test('例外路径命中', () => {
  assert.equal(isExempt('/cb/x', ['/cb']), true);
});
test('非例外路径', () => {
  assert.equal(isExempt('/api/x', ['/cb']), false);
});
