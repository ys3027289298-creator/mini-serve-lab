
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheHeaders, resolve, parseRange, notModified } from '../src/static.mjs';

test('带指纹长缓存', () => {
  assert.ok(cacheHeaders({ hashed: true })['cache-control'].includes('immutable'));
});
test('不带指纹只能协商', () => {
  assert.ok(cacheHeaders({ mtime: 0 })['cache-control'].includes('must-revalidate'));
});
test('普通路径解析', () => {
  assert.equal(resolve('/', '/a/b.js').path, 'a/b.js');
});
test('空路径给首页', () => {
  assert.equal(resolve('/', '/').path, 'index.html');
});
test('跳出根目录被拒', () => {
  assert.equal(resolve('/', '../etc/passwd').reason, 'escape');
});
test('中间回退被消化', () => {
  assert.equal(resolve('/', 'a/../b').path, 'b');
});
test('解析完整范围', () => {
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9, length: 10 });
});
test('只给起点', () => {
  assert.equal(parseRange('bytes=90-', 100).length, 10);
});
test('只给结尾取最后若干字节', () => {
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
});
test('起点越界不可满足', () => {
  assert.equal(parseRange('bytes=200-', 100).unsatisfiable, true);
});
test('非法范围返回 null', () => {
  assert.equal(parseRange('items=0-9', 100), null);
});
test('指纹一致返回未修改', () => {
  assert.equal(notModified('"abc"', '"abc"'), true);
});
test('弱校验前缀被忽略', () => {
  assert.equal(notModified('W/"abc"', '"abc"'), true);
});
test('指纹不同要重发', () => {
  assert.equal(notModified('"abc"', '"def"'), false);
});
test('无校验头要重发', () => {
  assert.equal(notModified(null, '"abc"'), false);
});
