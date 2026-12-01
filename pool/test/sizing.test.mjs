
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poolSize, leaseMs } from '../src/sizing.mjs';

test('池大小 = (数据库上限 - 运维预留) / 实例数，向下取整', () => {
  // 压测事故场景：上限 400，8 实例各拍 50 合计 400 超限
  assert.equal(poolSize({ dbMax: 400, instances: 8, opsReserve: 8 }), 49);
  assert.equal(poolSize({ dbMax: 100, instances: 3, opsReserve: 4 }), 32);
});

test('总连接数不超数据库上限', () => {
  for (const [dbMax, instances, ops] of [[400, 8, 8], [97, 8, 5], [10, 3, 2], [16, 8, 1]]) {
    const size = poolSize({ dbMax, instances, opsReserve: ops });
    assert.ok(size * instances + ops <= dbMax, `${size}*${instances}+${ops} <= ${dbMax}`);
  }
});

test('每实例不足一个连接时报错而不是静默超限', () => {
  assert.throws(() => poolSize({ dbMax: 5, instances: 8, opsReserve: 1 }), RangeError);
});

test('同样的输入给同样的数', () => {
  const args = { dbMax: 400, instances: 8, opsReserve: 8 };
  assert.equal(poolSize(args), poolSize(args));
});

test('租期 = 事务级耗时 p99 的 1.2 倍，向上取整', () => {
  // 100 个事务：99 个 100ms，1 个 500ms → 最近秩 p99 = 100ms
  const durations = [...Array(99).fill(100), 500];
  assert.equal(leaseMs(durations), 120);
  // p=1 覆盖最长的那个事务
  assert.equal(leaseMs(durations, { p: 1 }), 600);
});

test('租期按事务总时长而非单条语句', () => {
  // 长事务：13 条语句各 50ms，事务级耗时 650ms；按语句会拍出 60ms 必然误杀
  const txDurations = [650, 120, 100];
  const lease = leaseMs(txDurations, { p: 1, headroom: 1.2 });
  assert.equal(lease, 780);
  assert.ok(lease > 650);
});

test('同样的耗时样本重算两次结果一致', () => {
  const durations = [300, 100, 200, 150, 250];
  assert.equal(leaseMs(durations), leaseMs(durations));
});

test('非法输入报错', () => {
  assert.throws(() => poolSize({ dbMax: 0, instances: 8, opsReserve: 0 }), RangeError);
  assert.throws(() => poolSize({ dbMax: 100, instances: 0, opsReserve: 0 }), RangeError);
  assert.throws(() => leaseMs([]), RangeError);
  assert.throws(() => leaseMs([1], { p: 0 }), RangeError);
});
