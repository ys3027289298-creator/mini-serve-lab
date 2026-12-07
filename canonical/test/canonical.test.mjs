
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, lowerHost, canonicalSlash, same } from '../src/canonical.mjs';

test('去掉追踪参数', () => {
  assert.equal(normalize('https://a.com/x?utm_source=b'), 'https://a.com/x');
});
test('保留业务参数', () => {
  assert.ok(normalize('https://a.com/x?id=1&utm_source=b').includes('id=1'));
});
test('去掉默认端口', () => {
  assert.equal(normalize('https://a.com:443/x'), 'https://a.com/x');
});
test('去掉尾部斜杠', () => {
  assert.equal(normalize('https://a.com/x/'), 'https://a.com/x');
});
test('主机名转小写', () => {
  assert.equal(lowerHost('https://A.COM/x'), 'https://a.com/x');
});
test('路径大小写保留', () => {
  assert.equal(lowerHost('https://A.COM/X'), 'https://a.com/X');
});
test('要求斜杠时补上', () => {
  assert.equal(canonicalSlash('https://a.com/x', { keep: true }), 'https://a.com/x/');
});
test('不要求时去掉', () => {
  assert.equal(canonicalSlash('https://a.com/x/'), 'https://a.com/x');
});
test('带追踪参数的视为同一资源', () => {
  assert.equal(same('https://a.com/x?utm_source=b', 'https://A.com/x/'), true);
});
test('不同路径不是同一资源', () => {
  assert.equal(same('https://a.com/x', 'https://a.com/y'), false);
});
