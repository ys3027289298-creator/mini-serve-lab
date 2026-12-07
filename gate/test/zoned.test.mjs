
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createZonedBreaker,
  proportionalProbe,
  selectProbeTargets,
  resolveZones,
  ZONED_DEFAULTS,
} from '../src/zoned.mjs';

const TOPO = { zoneSizes: { a: 6, b: 7, c: 7 } };

function feed(breaker, events) {
  for (const e of [...events].sort((x, y) => x.t - y.t)) {
    breaker.record(e);
    breaker.evaluate(e.t);
  }
}

test('拓扑解析支持 zoneSizes 并生成约定实例 id', () => {
  const zones = resolveZones(TOPO);
  assert.deepEqual(zones.get('a'), ['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-6']);
  assert.equal(zones.get('c').length, 7);
});

test('3/6 恰好一半，达到 0.5 阈值只熔 a 区（事故首波）', () => {
  const b = createZonedBreaker({ ...TOPO, ratioThreshold: 0.5 });
  feed(b, [
    { t: 1_200, zone: 'a', instance: 'a-1', ok: false },
    { t: 2_600, zone: 'a', instance: 'a-2', ok: false },
    { t: 4_100, zone: 'a', instance: 'a-3', ok: false },
  ]);
  const opens = b.trace.filter((d) => d.action === 'open');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].zone, 'a');
  assert.equal(opens[0].failed, 3);
  assert.equal(opens[0].size, 6);
  assert.equal(opens[0].ratio, 0.5);
  const snap = b.snapshot();
  assert.equal(snap.a.status, 'open');
  assert.equal(snap.b.status, 'closed');
  assert.equal(snap.c.status, 'closed');
});

test('2/6 为三分之一，低于一半不熔断', () => {
  const b = createZonedBreaker({ ...TOPO, ratioThreshold: 0.5 });
  feed(b, [
    { t: 1_000, zone: 'a', instance: 'a-1', ok: false },
    { t: 2_000, zone: 'a', instance: 'a-2', ok: false },
  ]);
  assert.equal(b.trace.filter((d) => d.action === 'open').length, 0);
  assert.equal(b.snapshot().a.status, 'closed');
});

test('b 区 3/7≈0.43 不触发 0.5，4/7 才触发', () => {
  const b = createZonedBreaker({ ...TOPO, ratioThreshold: 0.5 });
  feed(b, ['b-1', 'b-2', 'b-3'].map((id, i) => ({ t: 1_000 + i * 100, zone: 'b', instance: id, ok: false })));
  assert.equal(b.snapshot().b.status, 'closed');
  feed(b, [{ t: 5_000, zone: 'b', instance: 'b-4', ok: false }]);
  assert.equal(b.snapshot().b.status, 'open');
});

test('其他区的故障不影响健康区判定（分区隔离）', () => {
  const b = createZonedBreaker(TOPO);
  feed(b, Array.from({ length: 7 }, (_, i) => ({ t: 1_000 + i, zone: 'c', instance: `c-${i + 1}`, ok: false })));
  assert.equal(b.snapshot().c.status, 'open');
  assert.equal(b.snapshot().a.status, 'closed');
  assert.equal(b.snapshot().b.status, 'closed');
});

test('已熔断的区不被后续观测重复触发，等待探针恢复', () => {
  const b = createZonedBreaker(TOPO);
  feed(b, ['a-1', 'a-2', 'a-3'].map((id, i) => ({ t: 1_000 + i * 100, zone: 'a', instance: id, ok: false })));
  feed(b, [{ t: 9_000, zone: 'a', instance: 'a-4', ok: false }]);
  assert.equal(b.trace.filter((d) => d.action === 'open').length, 1);
});

test('比例探针：6 实例区要求 ceil(0.3*6)=2，探通 2 个才通过', () => {
  assert.equal(proportionalProbe({ size: 6, results: [{ instance: 'a-1', ok: true }] }).pass, false);
  const r = proportionalProbe({
    size: 6,
    results: [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: true }],
  });
  assert.equal(r.pass, true);
  assert.equal(r.required, 2);
  // 探了 2 个但其中 1 个失败，通过数不够
  assert.equal(proportionalProbe({
    size: 6,
    results: [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: false }],
  }).pass, false);
  // 7 实例区要求 ceil(2.1)=3
  assert.equal(proportionalProbe({ size: 7, results: [1, 2].map((i) => ({ instance: `b-${i}`, ok: true })) }).pass, false);
  assert.equal(proportionalProbe({
    size: 7,
    results: [1, 2, 3].map((i) => ({ instance: `b-${i}`, ok: true })),
  }).required, 3);
});

test('探针取样确定性：失败实例优先，按比例取 required 个', () => {
  const ids = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-6'];
  const targets = selectProbeTargets({ zoneIds: ids, failedIds: ['a-3', 'a-1'], minRatio: 0.3 });
  assert.deepEqual(targets, ['a-1', 'a-3']); // 失败集排序后排在最前，取满 required=2
  const again = selectProbeTargets({ zoneIds: ids, failedIds: ['a-3', 'a-1'], minRatio: 0.3 });
  assert.deepEqual(again, targets);
  // 失败实例不足 required 时，用健康实例按字典序补齐
  const filled = selectProbeTargets({ zoneIds: ids, failedIds: ['a-6'], minRatio: 0.3 });
  assert.deepEqual(filled, ['a-6', 'a-1']);
});

test('探针失败清零连续轮数，连续达标轮数满足才关闸', () => {
  const b = createZonedBreaker({ ...TOPO, probeConfirmRounds: 2 });
  feed(b, ['a-1', 'a-2', 'a-3'].map((id, i) => ({ t: 1_000 + i * 100, zone: 'a', instance: id, ok: false })));
  const good = [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: true }];
  const r1 = b.probeRound('a', 20_000, good);
  assert.equal(r1.action, 'probe-confirm');
  assert.equal(b.snapshot().a.status, 'open');
  const rf = b.probeRound('a', 25_000, [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: false }]);
  assert.equal(rf.action, 'probe-fail');
  assert.equal(rf.streak, 0);
  b.probeRound('a', 30_000, good);
  const rClose = b.probeRound('a', 35_000, good);
  assert.equal(rClose.action, 'close');
  assert.equal(b.snapshot().a.status, 'closed');
});

test('默认一轮比例探针通过即关闭（事故修正配置）', () => {
  const b = createZonedBreaker(TOPO);
  feed(b, ['a-1', 'a-2', 'a-3'].map((id, i) => ({ t: 1_000 + i * 100, zone: 'a', instance: id, ok: false })));
  const d = b.probeRound('a', 154_100, [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: true }]);
  assert.equal(d.action, 'close');
  assert.equal(d.healthyRatio, 2 / 6);
});

test('窗口跨桶后计数重置，新桶内单实例失败不再触发', () => {
  const b = createZonedBreaker({ ...TOPO, windowMs: 30_000 });
  feed(b, ['a-1', 'a-2', 'a-3'].map((id, i) => ({ t: 29_000 + i * 100, zone: 'a', instance: id, ok: false })));
  assert.equal(b.snapshot().a.status, 'open');
  // 关闸后进入新桶，只剩 a-3 持续失败（1/6）
  b.probeRound('a', 40_000, [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: true }]);
  b.record({ t: 60_000, zone: 'a', instance: 'a-3', ok: false });
  b.evaluate(60_000);
  assert.equal(b.snapshot().a.status, 'closed');
});

test('默认配置常量符合叙事参数', () => {
  assert.equal(ZONED_DEFAULTS.ratioThreshold, 0.5);
  assert.equal(ZONED_DEFAULTS.probeRatio, 0.3);
  assert.equal(ZONED_DEFAULTS.windowMs, 30_000);
});
