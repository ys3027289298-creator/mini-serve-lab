
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createQueryCoalescer,
  createReuseIndex,
  CoalesceTimeoutError,
  TenantIsolationError,
} from '../src/coalesce.mjs';

const noSleep = async () => {};
const API = 'GET /api/orders';
const orderQuery = (tenantId) => ({ tenantId, userId: 'u1', status: 'paid', page: 1 });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('同键并发只真发一次，双方拿到同一结果且都有留痕', async () => {
  const c = createQueryCoalescer();
  let n = 0;
  const fn = async () => { n++; await new Promise((r) => setTimeout(r, 5)); return 'shared-result'; };
  const [a, b] = await Promise.all([
    c.run({ id: 'L1', api: API, query: orderQuery('t1'), fn }),
    c.run({ id: 'W1', api: API, query: orderQuery('t1'), fn }),
  ]);
  assert.equal(n, 1);
  assert.equal(a, 'shared-result');
  assert.equal(b, 'shared-result');
  assert.equal(c.stats.leaders, 1);
  assert.equal(c.stats.waiters, 1);
  // 反查：L1 的复用者是 W1
  const reused = c.reusedBy('L1');
  assert.equal(reused.length, 1);
  assert.equal(reused[0].id, 'W1');
  assert.equal(c.reusedFrom('W1').id, 'L1');
  assert.equal(c.reuse.get('L1').role, 'leader');
  assert.equal(c.reuse.get('W1').role, 'waiter');
});

test('事故回归：两个租户的相同查询各自真发、结果互不串', async () => {
  const c = createQueryCoalescer();
  const calls = [];
  const fn = (tenant) => async () => {
    calls.push(tenant);
    await new Promise((r) => setTimeout(r, 5));
    return `orders-of-${tenant}`;
  };
  const [r1, r2] = await Promise.all([
    c.run({ id: 'T1-L', api: API, query: orderQuery('t1'), fn: fn('t1') }),
    c.run({ id: 'T2-L', api: API, query: orderQuery('t2'), fn: fn('t2') }),
  ]);
  assert.deepEqual(calls.sort(), ['t1', 't2']);
  assert.equal(r1, 'orders-of-t1');
  assert.equal(r2, 'orders-of-t2');
  assert.equal(c.stats.leaders, 2);
  assert.equal(c.reusedBy('T1-L').length, 0);
  assert.equal(c.reusedBy('T2-L').length, 0);
});

test('每个请求事件都推给 logger（等待者不再无记录）', async () => {
  const events = [];
  const c = createQueryCoalescer({ logger: (e) => events.push(e) });
  await Promise.all([
    c.run({ id: 'L', api: API, query: orderQuery('t1'), fn: async () => 'ok' }),
    c.run({ id: 'W', api: API, query: orderQuery('t1'), fn: async () => 'ok' }),
  ]);
  const ids = new Set(events.map((e) => e.id));
  assert.ok(ids.has('L') && ids.has('W'));
  const joined = events.find((e) => e.id === 'W' && e.event === 'waiter-joined');
  assert.ok(joined, '等待者必须有 joined 留痕');
  assert.equal(joined.reuseOf, 'L');
  const shared = events.find((e) => e.id === 'W' && e.event === 'waiter-shared');
  assert.ok(shared);
});

test('等待者超时：role=waiter，直接返回超时，不调用它的 fn，发起者不受影响', async () => {
  const c = createQueryCoalescer();
  const gate = deferred();
  let waiterFnCalls = 0;
  const leaderP = c.run({
    id: 'L', api: API, query: orderQuery('t1'),
    leaderAttempts: 1, leaderTimeoutMs: 5000,
    fn: () => gate.promise,
  });
  const waiterP = c.run({
    id: 'W', api: API, query: orderQuery('t1'),
    waiterTimeoutMs: 20,
    fn: async () => { waiterFnCalls++; return 'should-not-happen'; },
  });
  await assert.rejects(waiterP, (err) => {
    assert.ok(err instanceof CoalesceTimeoutError);
    assert.equal(err.role, 'waiter');
    return true;
  });
  assert.equal(waiterFnCalls, 0); // 等待者超时不触发真实请求/重试
  assert.equal(c.stats.waiterTimeouts, 1);
  assert.equal(c.groups(), 1); // 发起组仍在途
  gate.resolve('leader-result');
  assert.equal(await leaderP, 'leader-result');
  assert.equal(c.reuse.get('W').outcome, 'waiter-timeout');
});

test('发起者超时：按重试策略重发，第二次成功（role=leader 的超时被重试）', async () => {
  const c = createQueryCoalescer({ sleep: noSleep });
  let calls = 0;
  const p = c.run({
    id: 'L', api: API, query: orderQuery('t1'),
    leaderAttempts: 2, leaderTimeoutMs: 20,
    fn: async () => {
      calls++;
      if (calls === 1) return new Promise(() => {}); // 第一次慢到超时
      return 'recovered';
    },
  });
  assert.equal(await p, 'recovered');
  assert.equal(callsSafe(c), 2);
  assert.equal(c.stats.leaderRetries, 1);
  assert.equal(c.stats.leaderTimeouts, 1);
  assert.equal(c.reuse.get('L').outcome, 'shared');
});

function callsSafe(c) { return c.stats.leaderAttemptCalls; }

test('发起者重试耗尽后失败：错误带 leader 角色', async () => {
  const c = createQueryCoalescer({ sleep: noSleep });
  const p = c.run({
    id: 'L', api: API, query: orderQuery('t1'),
    leaderAttempts: 2, leaderTimeoutMs: 15,
    fn: async () => new Promise(() => {}),
  });
  await assert.rejects(p, (err) => {
    assert.ok(err instanceof CoalesceTimeoutError);
    assert.equal(err.role, 'leader');
    return true;
  });
  assert.equal(c.stats.leaderRetries, 1);
});

test('领导者失败后等待者各自独立重试一次并拿到自己的结果（不再一律广播失败）', async () => {
  const c = createQueryCoalescer();
  let leaderCalls = 0;
  let waiterCalls = 0;
  const leaderP = c.run({
    id: 'L', api: API, query: orderQuery('t1'),
    leaderAttempts: 1,
    fn: async () => { leaderCalls++; throw Object.assign(new Error('downstream 503'), { status: 503 }); },
  });
  const waiterP = c.run({
    id: 'W', api: API, query: orderQuery('t1'),
    waiterRetry: true,
    fn: async () => { waiterCalls++; return 'waiter-own-success'; },
  });
  await assert.rejects(leaderP, /downstream 503/);
  assert.equal(await waiterP, 'waiter-own-success');
  assert.equal(leaderCalls, 1);
  assert.equal(waiterCalls, 1); // 等待者的 fn 被独立调用一次
  assert.equal(c.stats.waiterRetries, 1);
  assert.equal(c.reuse.get('W').outcome, 'waiter-retry-ok');
  assert.deepEqual(c.reusedBy('L').map((r) => r.id), ['W']); // 复用关系仍可反查
});

test('关闭等待者自重试时，等待者直接收到领导者的错误（旧行为保留为可选项）', async () => {
  const c = createQueryCoalescer();
  const leaderP = c.run({
    id: 'L', api: API, query: orderQuery('t1'), leaderAttempts: 1,
    fn: async () => { throw new Error('boom'); },
  });
  const waiterP = c.run({
    id: 'W', api: API, query: orderQuery('t1'), waiterRetry: false,
    fn: async () => 'never',
  });
  await assert.rejects(leaderP, /boom/);
  await assert.rejects(waiterP, /boom/);
  assert.equal(c.stats.waiterRetries, 0);
});

test('等待者自重试也失败时，把它自己的错误返回给调用方', async () => {
  const c = createQueryCoalescer();
  const leaderP = c.run({
    id: 'L', api: API, query: orderQuery('t1'), leaderAttempts: 1,
    fn: async () => { throw new Error('leader-bad'); },
  });
  const waiterP = c.run({
    id: 'W', api: API, query: orderQuery('t1'),
    fn: async () => { throw new Error('waiter-bad'); },
  });
  await assert.rejects(leaderP, /leader-bad/);
  await assert.rejects(waiterP, /waiter-bad/);
  assert.equal(c.reuse.get('W').outcome, 'waiter-retry-failed');
});

test('合并层租户守卫：同键不同租户默认隔离执行并记违规，不共享结果', async () => {
  const c = createQueryCoalescer();
  const lp = c.run({
    id: 'L', key: 'raw-key', api: API, tenant: 't1',
    leaderAttempts: 1, fn: async () => 'leader-t1',
  });
  const wp = c.run({
    id: 'W', key: 'raw-key', api: API, tenant: 't2',
    fn: async () => 'waiter-t2-isolated',
  });
  assert.equal(await lp, 'leader-t1');
  assert.equal(await wp, 'waiter-t2-isolated');
  assert.equal(c.stats.tenantViolations, 1);
  assert.equal(c.stats.isolated, 1);
  const v = c.violations()[0];
  assert.equal(v.expected, JSON.stringify('t1'));
  assert.equal(v.actual, JSON.stringify('t2'));
  assert.equal(c.reusedBy('L').length, 0); // 隔离请求不算复用
});

test('合并层租户守卫：onTenantMismatch=reject 时拒绝且不执行 fn', async () => {
  const c = createQueryCoalescer({ onTenantMismatch: 'reject' });
  // 必须并发到达：守卫针对的是在途合并组，发起者结束摘组后即为新一轮
  const leaderP = c.run({ id: 'L', key: 'k', tenant: 't1', leaderAttempts: 1, fn: async () => 'ok' });
  let called = 0;
  const waiterP = c.run({ id: 'W', key: 'k', tenant: 't2', fn: async () => { called++; return 'x'; } });
  await assert.rejects(
    waiterP,
    (err) => err instanceof TenantIsolationError && err.code === 'TENANT_MISMATCH'
  );
  await leaderP;
  assert.equal(called, 0);
  assert.equal(c.stats.tenantViolations, 1);
});

test('外部台账使用独立时钟时，复用反查与保留期仍正确（时钟不串用）', async () => {
  // 台账用固定假时钟，合并器用默认真实时钟：历史上合并器传入的 at 会让台账误判过期
  let t = 1_700_000_000_000;
  const idx = createReuseIndex({ retentionMs: 60_000, now: () => t });
  const c = createQueryCoalescer({ reuse: idx });
  await Promise.all([
    c.run({ id: 'L', api: API, query: orderQuery('t1'), fn: async () => 'ok' }),
    c.run({ id: 'W', api: API, query: orderQuery('t1'), fn: async () => 'ok' }),
  ]);
  assert.deepEqual(c.reusedBy('L').map((r) => r.id), ['W']);
  assert.equal(c.reusedFrom('W').id, 'L');
  t += 61_000; // 台账时钟走过保留窗口
  assert.equal(c.reusedBy('L').length, 0);
});

test('完成后同键可开启新一轮合并', async () => {
  const c = createQueryCoalescer();
  let n = 0;
  const fn = async () => ++n;
  assert.equal(await c.run({ id: 'L1', api: API, query: orderQuery('t1'), fn }), 1);
  assert.equal(await c.run({ id: 'L2', api: API, query: orderQuery('t1'), fn }), 2);
  assert.equal(n, 2);
  assert.equal(c.groups(), 0);
});
