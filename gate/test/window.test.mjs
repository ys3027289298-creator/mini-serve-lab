
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketStart, bucketEnd, addObservation, emptyBucketStat, aggregateByBucket } from '../src/window.mjs';

test('桶起点按固定锚点对齐窗口长度', () => {
  assert.equal(bucketStart(0, 30_000), 0);
  assert.equal(bucketStart(29_999, 30_000), 0);
  assert.equal(bucketStart(30_000, 30_000), 30_000);
  assert.equal(bucketStart(75_000, 30_000), 60_000);
});

test('非零锚点同样确定', () => {
  assert.equal(bucketStart(100_000, 30_000, 5_000), 95_000);
  assert.equal(bucketEnd(95_000, 30_000, 5_000), 125_000);
});

test('非法窗口参数抛错', () => {
  assert.throws(() => bucketStart(1, 0), RangeError);
  assert.throws(() => bucketStart(NaN, 1000), TypeError);
});

test('一次超时把实例计入失败集合，重复观测去重', () => {
  const s = emptyBucketStat();
  addObservation(s, { t: 1, zone: 'a', instance: 'a-1', ok: false });
  addObservation(s, { t: 2, zone: 'a', instance: 'a-1', ok: false });
  addObservation(s, { t: 3, zone: 'a', instance: 'a-2', ok: true });
  assert.equal(s.failed.size, 1);
  assert.equal(s.instances.size, 2);
  assert.equal(s.timeoutEvents, 2);
});

test('聚合按桶和作用域分组，时间乱序输入结果不变', () => {
  const events = [
    { t: 31_000, zone: 'a', instance: 'a-2', ok: false },
    { t: 1_000, zone: 'a', instance: 'a-1', ok: false },
    { t: 2_000, zone: 'b', instance: 'b-1', ok: false },
    { t: 32_000, zone: 'a', instance: 'a-3', ok: false },
  ];
  const b1 = aggregateByBucket(events, { windowMs: 30_000 });
  const b2 = aggregateByBucket([...events].reverse(), { windowMs: 30_000 });
  assert.equal(b1.size, 2);
  const first = b1.get(0);
  assert.equal(first.get('a').failed.size, 1);
  assert.equal(first.get('b').failed.size, 1);
  assert.equal(b1.get(30_000).get('a').failed.size, 2);
  // 乱序重放得到完全相同的聚合结构
  assert.deepEqual([...b1.entries()].map(([k, v]) => [k, [...v.entries()].map(([s, st]) => [s, [...st.failed]])]),
    [...b2.entries()].map(([k, v]) => [k, [...v.entries()].map(([s, st]) => [s, [...st.failed]])]));
});
