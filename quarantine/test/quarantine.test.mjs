
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, shouldQuarantine, ttl } from '../src/quarantine.mjs';

test('放入后可查到', () => {
  const q = create();
  q.put('k', 'bad', 1000);
  assert.equal(q.has('k').quarantined, true);
});
test('理由被保留', () => {
  const q = create();
  q.put('k', 'timeout', 1000);
  assert.equal(q.has('k').reason, 'timeout');
});
test('过期后不再隔离', () => {
  const q = create();
  q.put('k', 'x', 100);
  assert.equal(q.has('k', Date.now() + 1000).quarantined, false);
});
test('解除隔离', () => {
  const q = create();
  q.put('k', 'x', 1000);
  q.release('k');
  assert.equal(q.has('k').quarantined, false);
});
test('超过上限淘汰最旧', () => {
  const q = create({ maxEntries: 2 });
  q.put('a', 'x', 1000);
  q.put('b', 'x', 1000);
  q.put('c', 'x', 1000);
  assert.equal(q.size, 2);
});
test('达到阈值才隔离', () => {
  assert.equal(shouldQuarantine(3).quarantine, true);
});
test('未达阈值不隔离', () => {
  assert.equal(shouldQuarantine(2).quarantine, false);
});
test('隔离时长递增', () => {
  assert.ok(ttl(5) > ttl(4));
});
test('隔离时长有上限', () => {
  assert.equal(ttl(99), 300000);
});
