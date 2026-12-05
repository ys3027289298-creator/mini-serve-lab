
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrail } from '../src/trail.mjs';

test('慢请求必留', () => {
  const t = createTrail({ sampleRate: 0, rand: () => 0.99 });
  assert.equal(t.record({ id: 1, durMs: 2000 }).kept, true);
});
test('快请求按采样丢弃', () => {
  const t = createTrail({ sampleRate: 0, rand: () => 0.99 });
  assert.equal(t.record({ id: 1, durMs: 10 }).kept, false);
});
test('采样命中则保留', () => {
  const t = createTrail({ sampleRate: 1, rand: () => 0 });
  assert.equal(t.record({ id: 1, durMs: 10 }).kept, true);
});
test('标记慢请求', () => {
  const t = createTrail({ slowMs: 100 });
  t.record({ id: 1, durMs: 500 });
  assert.equal(t.all()[0].slow, true);
});
test('字段裁剪', () => {
  const t = createTrail();
  const p = t.project({ id: 1, path: '/a', body: 'secret' });
  assert.equal(p.body, undefined);
  assert.equal(p.path, '/a');
});
test('按 trace 分组', () => {
  const t = createTrail({ sampleRate: 1, rand: () => 0 });
  t.record({ id: 1, traceId: 't1' });
  t.record({ id: 2, traceId: 't1' });
  t.record({ id: 3, traceId: 't2' });
  assert.equal(t.groupByTrace().get('t1').length, 2);
});
test('统计保留与丢弃', () => {
  const t = createTrail({ sampleRate: 0, rand: () => 0.99 });
  t.record({ id: 1, durMs: 1 });
  t.record({ id: 2, durMs: 5000 });
  assert.deepEqual([t.keptCount, t.droppedCount], [1, 1]);
});
test('有效采样率', () => {
  const t = createTrail({ sampleRate: 0.5, rand: () => 0.2 });
  t.record({ id: 1, durMs: 1 });
  assert.equal(t.effectiveRate(), 1);
});
