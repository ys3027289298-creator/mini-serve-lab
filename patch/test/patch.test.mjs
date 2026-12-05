
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, guard, protect, isEmpty } from '../src/patch.mjs';

test('覆盖已有字段', () => {
  assert.equal(apply({ a: 1 }, { a: 2 }).value.a, 2);
});
test('未知字段被加上', () => {
  assert.equal(apply({}, { b: 1 }).value.b, 1);
});
test('undefined 不算修改', () => {
  assert.equal(apply({ a: 1 }, { a: undefined }).value.a, 1);
});
test('null 表示清空', () => {
  assert.equal(apply({ a: 1 }, { a: null }).value.a, null);
});
test('数组默认替换', () => {
  assert.deepEqual(apply({ a: [1, 2] }, { a: [3] }).value.a, [3]);
});
test('数组可配置合并', () => {
  assert.deepEqual(apply({ a: [1] }, { a: [2] }, { arrayStrategy: 'merge' }).value.a, [1, 2]);
});
test('记录变更字段', () => {
  assert.deepEqual(apply({ a: 1 }, { a: 2, b: 3 }).changed.sort(), ['a', 'b']);
});
test('版本一致通过', () => {
  assert.equal(guard(3, 3).ok, true);
});
test('版本不一致冲突', () => {
  assert.equal(guard(3, 2).reason, 'conflict');
});
test('缺版本号被拒', () => {
  assert.equal(guard(3, undefined).reason, 'need_version');
});
test('通过后版本加一', () => {
  assert.equal(guard(3, 3).next, 4);
});
test('不可变字段被剔除', () => {
  assert.deepEqual(protect({ id: 9, name: 'x' }, ['id']).dropped, ['id']);
});
test('空补丁被识别', () => {
  assert.equal(isEmpty({}), true);
});
test('非空补丁不误判', () => {
  assert.equal(isEmpty({ a: 1 }), false);
});
