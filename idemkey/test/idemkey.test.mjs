
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, occupy, settle, ttl } from '../src/idemkey.mjs';

test('同一窗口内键相同', () => {
  assert.equal(build('u', 'r', 100, 1000), build('u', 'r', 900, 1000));
});
test('跨窗口键不同', () => {
  assert.notEqual(build('u', 'r', 100, 1000), build('u', 'r', 1100, 1000));
});
test('不同资源键不同', () => {
  assert.notEqual(build('u', 'a', 0, 1000), build('u', 'b', 0, 1000));
});
test('首次占位成功', () => {
  assert.equal(occupy(new Map(), 'k').ok, true);
});
test('重复占位失败', () => {
  const m = new Map();
  occupy(m, 'k');
  assert.equal(occupy(m, 'k').ok, false);
});
test('重复时返回第一次的结果', () => {
  const m = new Map();
  occupy(m, 'k'); settle(m, 'k', { id: 1 });
  assert.equal(occupy(m, 'k').result.id, 1);
});
test('未占位不能写结果', () => {
  assert.equal(settle(new Map(), 'k', {}).reason, 'not_occupied');
});
test('有效期比窗口长', () => {
  assert.ok(ttl(1000) > 1000);
});
