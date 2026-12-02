
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSplitter } from '../src/experiment.mjs';

const manyKeys = (n) => Array.from({ length: n }, (_, i) => 'u' + i);

test('同一分流键重放两次分组相同', () => {
  const s = createSplitter();
  const keys = manyKeys(500);
  const run1 = keys.map((k) => s.groupOf(k));
  const run2 = keys.map((k) => s.groupOf(k));
  assert.deepEqual(run1, run2);
});

test('桶号落在 [0, buckets)', () => {
  const s = createSplitter({ buckets: 50 });
  for (const k of manyKeys(1000)) {
    const b = s.bucketOf(k);
    assert.ok(b >= 0 && b < 50);
  }
});

test('登录迁移后用户 id 继承设备 id 的桶，登录前后同组', () => {
  const s = createSplitter();
  const before = s.groupOf('device-1');
  s.migrate('device-1', 'user-1');
  assert.equal(s.bucketOf('user-1'), s.bucketOf('device-1'));
  assert.equal(s.groupOf('user-1'), before);
});

test('迁移只发生一次，重复迁移是幂等空操作', () => {
  const s = createSplitter();
  const first = s.migrate('device-1', 'user-1');
  assert.equal(first.ok, true);
  const again = s.migrate('device-2', 'user-1');
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already_migrated');
  assert.equal(s.bucketOf('user-1'), first.bucket);
});

test('均匀性检验：FNV-1a 在阈值内', () => {
  const s = createSplitter({ buckets: 100, threshold: 0.2 });
  const r = s.checkUniformity(manyKeys(100000));
  assert.equal(r.ok, true);
  assert.ok(r.maxDeviation <= 0.2);
});

test('均匀性检验：坏哈希超阈值被拒，可换哈希', () => {
  const bad = createSplitter({ hash: (str) => str.length });
  assert.equal(bad.checkUniformity(manyKeys(10000)).ok, false);
});

test('实验组比例 50% 的误差不超过两成', () => {
  const s = createSplitter();
  const keys = manyKeys(50000);
  const exp = keys.filter((k) => s.groupOf(k) === 'experiment').length / keys.length;
  assert.ok(Math.abs(exp - 0.5) / 0.5 <= 0.2, `ratio ${exp}`);
});

test('轮转分布最均匀但重放不稳，哈希稳定，对照选哈希', () => {
  const s = createSplitter({ buckets: 100 });
  const { winner, rows } = s.compare(manyKeys(10000));
  const rr = rows.find((r) => r.name === 'roundRobin');
  const hs = rows.find((r) => r.name === 'hash');
  assert.ok(rr.deviation <= hs.deviation);
  assert.ok(rr.stability < 1);
  assert.equal(hs.stability, 1);
  assert.equal(winner, 'hash');
});

test('非法参数抛错', () => {
  assert.throws(() => createSplitter({ buckets: 0 }), RangeError);
  assert.throws(() => createSplitter({ buckets: 3.5 }), RangeError);
  assert.throws(() => createSplitter({ threshold: 0 }), RangeError);
  assert.throws(() => createSplitter({ threshold: 1.5 }), RangeError);
});
