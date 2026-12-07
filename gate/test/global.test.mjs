
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGlobalBreaker, resolveInstances, GLOBAL_DEFAULTS } from '../src/global.mjs';

const TOPO = { zoneSizes: { a: 6, b: 7, c: 7 } };

function feed(breaker, events) {
  for (const e of [...events].sort((x, y) => x.t - y.t)) {
    breaker.record(e);
    breaker.evaluate(e.t);
  }
}

test('拓扑展开为 20 个排序实例，默认探针目标是字典序第一的 a-1', () => {
  const ids = resolveInstances(TOPO);
  assert.equal(ids.length, 20);
  assert.equal(ids[0], 'a-1');
  const b = createGlobalBreaker(TOPO);
  assert.equal(b.probeInstance, 'a-1');
  assert.equal(b.snapshot().fleet, 20);
});

test('跨区凑够 3 个不同失败实例即全局熔断（事故机制）', () => {
  const b = createGlobalBreaker(TOPO, { failThreshold: 3 });
  feed(b, [
    { t: 1_000, zone: 'a', instance: 'a-1', ok: false },
    { t: 2_000, zone: 'a', instance: 'a-2', ok: false },
    { t: 3_000, zone: 'b', instance: 'b-1', ok: false },
  ]);
  const opens = b.trace.filter((d) => d.action === 'open');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].scope, '*');
  assert.equal(opens[0].fleet, 20);
  assert.equal(opens[0].failed, 3);
  assert.equal(b.snapshot().status, 'open');
});

test('只有 2 个失败不熔断，重复超时不增加去重实例数', () => {
  const b = createGlobalBreaker(TOPO);
  feed(b, [
    { t: 1_000, zone: 'a', instance: 'a-1', ok: false },
    { t: 1_500, zone: 'a', instance: 'a-1', ok: false },
    { t: 2_000, zone: 'c', instance: 'c-7', ok: false },
  ]);
  assert.equal(b.trace.filter((d) => d.action === 'open').length, 0);
});

test('全局门只认固定探针实例：a-1 探通即整体关闭，不管其他区', () => {
  const b = createGlobalBreaker(TOPO);
  // 3 个失败全在 c 区（真实故障在 c），探针目标 a-1 全程健康
  feed(b, ['c-1', 'c-2', 'c-3'].map((id, i) => ({ t: 1_000 + i * 100, zone: 'c', instance: id, ok: false })));
  assert.equal(b.snapshot().status, 'open');
  const d = b.probeRound(20_000, [{ instance: 'a-1', ok: true }]);
  assert.equal(d.action, 'close');
  assert.equal(d.probeInstance, 'a-1');
  assert.equal(b.snapshot().status, 'closed');
});

test('探针目标失败则保持熔断且连续计数清零', () => {
  const b = createGlobalBreaker({ ...TOPO, probeConfirmRounds: 2 });
  feed(b, ['a-1', 'a-2', 'a-3'].map((id, i) => ({ t: 1_000 + i * 100, zone: 'a', instance: id, ok: false })));
  const fail = b.probeRound(20_000, [{ instance: 'a-1', ok: false }]);
  assert.equal(fail.action, 'probe-fail');
  assert.equal(fail.streak, 0);
  assert.equal(b.snapshot().status, 'open');
  const ok1 = b.probeRound(25_000, [{ instance: 'a-1', ok: true }]);
  assert.equal(ok1.action, 'probe-confirm');
  const ok2 = b.probeRound(30_000, [{ instance: 'a-1', ok: true }]);
  assert.equal(ok2.action, 'close');
});

test('非 open 状态下探针返回 noop 且不写轨迹', () => {
  const b = createGlobalBreaker(TOPO);
  const r = b.probeRound(1_000, [{ instance: 'a-1', ok: true }]);
  assert.equal(r.action, 'noop');
  assert.equal(b.trace.length, 0);
});

test('跨桶后全局计数重置', () => {
  const b = createGlobalBreaker(TOPO, { windowMs: 30_000 });
  feed(b, ['a-1', 'a-2'].map((id, i) => ({ t: 29_000 + i * 100, zone: 'a', instance: id, ok: false })));
  assert.equal(b.snapshot().status, 'closed');
  // 新桶里再凑 3 个才触发
  feed(b, [
    { t: 31_000, zone: 'a', instance: 'a-3', ok: false },
    { t: 31_100, zone: 'b', instance: 'b-1', ok: false },
  ]);
  assert.equal(b.snapshot().status, 'closed'); // 新桶仅 2 个
  feed(b, [{ t: 31_200, zone: 'c', instance: 'c-1', ok: false }]);
  assert.equal(b.snapshot().status, 'open');
});

test('默认阈值就是事故配置 3', () => {
  assert.equal(GLOBAL_DEFAULTS.failThreshold, 3);
  assert.equal(GLOBAL_DEFAULTS.probeInstance, null);
});
