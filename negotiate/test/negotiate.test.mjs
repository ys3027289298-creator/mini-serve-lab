
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAccept, choose, chooseEncoding, varyKey } from '../src/negotiate.mjs';

test('解析单项', () => {
  assert.deepEqual(parseAccept('application/json'), [{ type: 'application/json', q: 1 }]);
});
test('解析质量值', () => {
  assert.equal(parseAccept('a/b;q=0.5')[0].q, 0.5);
});
test('按质量排序', () => {
  assert.equal(parseAccept('a/b;q=0.1, c/d;q=0.9')[0].type, 'c/d');
});
test('空头返回空数组', () => {
  assert.deepEqual(parseAccept(''), []);
});
test('精确匹配优先', () => {
  assert.equal(choose('application/json', ['text/html', 'application/json']).type, 'application/json');
});
test('类型通配', () => {
  assert.equal(choose('text/*', ['application/json', 'text/html']).type, 'text/html');
});
test('全通配取第一个', () => {
  assert.equal(choose('*/*', ['application/json']).type, 'application/json');
});
test('不可接受返回 null', () => {
  assert.equal(choose('image/png', ['text/html']).type, null);
});
test('q 为零视为拒绝', () => {
  assert.equal(choose('image/png;q=0', ['image/png']).type, null);
});
test('无头时取第一个', () => {
  assert.equal(choose('', ['a/b']).type, 'a/b');
});
test('编码协商按客户端偏好', () => {
  // q 相同时，客户端列在前面的就是偏好的
  assert.equal(chooseEncoding('gzip, br', ['br', 'gzip']), 'gzip');
});
test('编码协商取客户端首选', () => {
  assert.equal(chooseEncoding('br, gzip', ['gzip', 'br']), 'br');
});
test('编码都不支持回落 identity', () => {
  assert.equal(chooseEncoding('zstd', ['gzip']), 'identity');
});
test('无编码头取第一个', () => {
  assert.equal(chooseEncoding('', ['gzip']), 'gzip');
});
test('变体键含内容类型', () => {
  assert.ok(varyKey('/a', 'application/json').includes('json'));
});
