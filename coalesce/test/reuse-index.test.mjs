
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReuseIndex, toTrailEntries } from '../src/reuse.mjs';

function clock(start = 0) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

test('发起者与每个等待者都有独立记录', () => {
  const idx = createReuseIndex();
  idx.recordRequest({ id: 'L1', role: 'leader', key: 'k', api: 'E', tenant: 't1' });
  idx.recordRequest({ id: 'W1', role: 'waiter', key: 'k', api: 'E', tenant: 't1' });
  idx.recordRequest({ id: 'W2', role: 'waiter', key: 'k', api: 'E', tenant: 't1' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W1', key: 'k', api: 'E' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W2', key: 'k', api: 'E' });
  assert.equal(idx.size, 3);
  assert.deepEqual(idx.all().map((r) => r.id).sort(), ['L1', 'W1', 'W2']);
});

test('反查：从一个发起请求找到所有复用它的等待者', () => {
  const idx = createReuseIndex();
  idx.recordRequest({ id: 'L1', role: 'leader' });
  idx.recordRequest({ id: 'W1', role: 'waiter' });
  idx.recordRequest({ id: 'W2', role: 'waiter' });
  idx.recordRequest({ id: 'L2', role: 'leader' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W1' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W2' });
  idx.recordReuse({ leaderId: 'L2', waiterId: 'W1' }); // W1 也可能复用别的组（不同时段）
  const byLeader = idx.reusedBy('L1').map((r) => r.id).sort();
  assert.deepEqual(byLeader, ['W1', 'W2']);
  assert.deepEqual(idx.reusedByIds('L2'), ['W1']);
});

test('正查：等待者记录它复用了哪一次真实请求', () => {
  const idx = createReuseIndex();
  idx.recordRequest({ id: 'L1', role: 'leader', outcome: 'shared' });
  idx.recordRequest({ id: 'W1', role: 'waiter' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W1' });
  assert.equal(idx.reusedFrom('W1').id, 'L1');
  assert.equal(idx.reusedFrom('L1'), null);
  assert.equal(idx.reusedFrom('missing'), null);
});

test('关系边与事件标记可读出完整复用拓扑', () => {
  const idx = createReuseIndex();
  idx.recordRequest({ id: 'L1' });
  idx.recordRequest({ id: 'W1' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W1', key: 'order:t1', api: 'GET /api/orders' });
  idx.mark('W1', { outcome: 'waiter-retry-ok' });
  const edges = idx.relations();
  assert.equal(edges.length, 1);
  assert.equal(edges[0].leaderId, 'L1');
  assert.equal(edges[0].waiterId, 'W1');
  assert.equal(idx.get('W1').outcome, 'waiter-retry-ok');
});

test('保留期由排查窗口定：过期关系被惰性清除，反查不再返回', () => {
  const cl = clock(1_000_000);
  const idx = createReuseIndex({ investigationWindowMs: 60_000, now: cl.now });
  idx.recordRequest({ id: 'L1', role: 'leader' });
  idx.recordRequest({ id: 'W1', role: 'waiter' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W1' });
  assert.equal(idx.reusedBy('L1').length, 1);

  cl.tick(61_000); // 超过排查窗口
  assert.equal(idx.reusedBy('L1').length, 0);
  assert.equal(idx.reusedFrom('W1'), null);
  assert.equal(idx.relations().length, 0);
  assert.equal(idx.size, 0);
});

test('显式 prune 与违规台账同样受保留期约束', () => {
  const cl = clock(0);
  const idx = createReuseIndex({ retentionMs: 100, now: cl.now });
  idx.recordViolation({ code: 'TENANT_MISMATCH', key: 'k' });
  assert.equal(idx.violationCount, 1);
  cl.tick(101);
  idx.prune();
  assert.equal(idx.violationCount, 0);
});

test('toTrailEntries 投影出可进日志系统的条目并带复用关系', () => {
  const idx = createReuseIndex();
  idx.recordRequest({ id: 'L1', role: 'leader', api: 'GET /api/orders', traceId: 'tr1' });
  idx.recordRequest({ id: 'W1', role: 'waiter', api: 'GET /api/orders', traceId: 'tr2' });
  idx.recordReuse({ leaderId: 'L1', waiterId: 'W1' });
  const entries = toTrailEntries(idx.all());
  const w = entries.find((e) => e.id === 'W1');
  assert.equal(w.reuseOf, 'L1');
  assert.equal(w.role, 'waiter');
  assert.equal(w.path, 'GET /api/orders');
});
