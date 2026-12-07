
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budget, burn, alert, timeToExhaust } from '../src/slo.mjs';

test('错误预算按目标算', () => {
  assert.ok(budget(1000000, 0).allowed > 0);
});
test('无错误时预算全剩', () => {
  assert.equal(budget(1000000, 0).ratio, 0);
});
test('超出后剩余为零', () => {
  assert.equal(budget(1000, 9999).left, 0);
});
test('燃烧率在目标内小于一', () => {
  assert.ok(burn(0.0001, 0.999) < 1);
});
test('燃烧率超标大于一', () => {
  assert.ok(burn(0.01, 0.999) > 1);
});
test('两个窗口同时超标才告警', () => {
  const r = alert([{ name: '5m', burn: 20, threshold: 14 }, { name: '1h', burn: 20, threshold: 6 }]);
  assert.equal(r.fire, true);
});
test('只有一个窗口超标不告警', () => {
  const r = alert([{ name: '5m', burn: 20, threshold: 14 }, { name: '1h', burn: 1, threshold: 6 }]);
  assert.equal(r.fire, false);
});
test('预算耗尽时间', () => {
  const r = timeToExhaust(1000000, 999999, 3600000);
  assert.equal(r.exhausted, true);
});
test('无错误时永不耗尽', () => {
  assert.equal(timeToExhaust(1000000, 0, 3600000).ms, Infinity);
});
