
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, follow, keepMethod, safeTarget } from '../src/redirect.mjs';

test('绝对地址原样返回', () => {
  assert.equal(resolve('https://a.com/x', 'https://b.com/y'), 'https://b.com/y');
});
test('根路径补主机', () => {
  assert.equal(resolve('https://a.com/x', '/y'), 'https://a.com/y');
});
test('相对路径基于当前目录', () => {
  assert.equal(resolve('https://a.com/d/x', 'y'), 'https://a.com/d/y');
});
test('正常链可跟随', () => {
  assert.equal(follow(['a', 'b', 'c']).ok, true);
});
test('超过跳数被拒', () => {
  assert.equal(follow(['a', 'b', 'c', 'd', 'e', 'f'], { maxHops: 3 }).reason, 'too_many_hops');
});
test('循环被识别', () => {
  assert.equal(follow(['a', 'b', 'a']).reason, 'loop');
});
test('307 保持方法', () => {
  assert.equal(keepMethod(307).keep, true);
});
test('301 变 GET', () => {
  assert.equal(keepMethod(301).becomes, 'GET');
});
test('内部跳转放行', () => {
  assert.equal(safeTarget('/login', []).ok, true);
});
test('白名单域放行', () => {
  assert.equal(safeTarget('https://a.com/x', ['a.com']).ok, true);
});
test('非白名单域被拒', () => {
  assert.equal(safeTarget('https://evil.com/x', ['a.com']).reason, 'open_redirect');
});
