
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weight, trip, probe, avail } from '../src/gate.mjs';

test('正常实例权重为一', () => {
  assert.equal(weight({}), 1);
});
test('失败实例权重为零', () => {
  assert.equal(weight({ failed: true }), 0);
});
test('启动中权重减半', () => {
  assert.equal(weight({ starting: true }), 0.5);
});
test('达到阈值熔断', () => {
  assert.equal(trip(3, 3).open, true);
});
test('未达阈值不熔断', () => {
  assert.equal(trip(2, 3).open, false);
});
test('探针连续成功才关', () => {
  assert.equal(probe({ streak: 1 }, true, 3).close, false);
});
test('探针失败清零', () => {
  assert.equal(probe({ streak: 2 }, false, 3).streak, 0);
});
test('达到次数关闭', () => {
  assert.equal(probe({ streak: 2 }, true, 3).close, true);
});
test('全部失败不可用', () => {
  assert.equal(avail([{ failed: true }]).ok, false);
});
test('部分失败仍可用', () => {
  assert.equal(avail([{}, { failed: true }]).ok, true);
});
test('可用比例按权重', () => {
  assert.equal(avail([{}, { failed: true }]).ratio, 0.5);
});
