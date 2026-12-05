
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watermark, drop, dropByPriority, effectiveRate } from '../src/backpressure.mjs';

test('到高水位暂停', () => {
  assert.equal(watermark(90).paused, true);
});
test('未到高水位不暂停', () => {
  assert.equal(watermark(50).paused, false);
});
test('低于低水位恢复', () => {
  assert.equal(watermark(10, { paused: true }).paused, false);
});
test('中间区间保持原状态', () => {
  assert.equal(watermark(50, { paused: true }).paused, true);
});
test('丢最新', () => {
  const r = drop('newest', [1, 2], 3);
  assert.deepEqual(r.queue, [1, 2]);
  assert.equal(r.dropped, 3);
});
test('丢最旧', () => {
  const r = drop('oldest', [1, 2], 3);
  assert.deepEqual(r.queue, [2, 3]);
  assert.equal(r.dropped, 1);
});
test('空队列丢最旧时丢新来的', () => {
  assert.equal(drop('oldest', [], 3).dropped, 3);
});
test('未满时按优先级直接入队', () => {
  assert.equal(dropByPriority([{ id: 1 }], { id: 2 }).dropped, null);
});
test('满时挤掉非高优先级', () => {
  const r = dropByPriority([{ id: 1, priority: 'low' }, { id: 2, priority: 'high' }], { id: 3 }, { max: 2 });
  assert.equal(r.dropped.id, 1);
});
test('全是高优先级时丢新来的', () => {
  const r = dropByPriority([{ id: 1, priority: 'high' }, { id: 2, priority: 'high' }], { id: 3 }, { max: 2 });
  assert.equal(r.dropped.id, 3);
});
test('速率换算到每秒', () => {
  assert.equal(effectiveRate(100, 0, 1000).produced, 100);
});
test('积压等于生产减消费', () => {
  assert.equal(effectiveRate(100, 60, 1000).backlog, 40);
});
test('窗口为零安全', () => {
  assert.equal(effectiveRate(1, 1, 0), 0);
});
