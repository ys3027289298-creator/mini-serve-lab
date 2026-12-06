// 事故修复验证脚本：不依赖测试框架，node coalesce/verify.mjs 直接运行。
// 每个修复点一条硬断言；全部通过则写 verification-results.json 并以 0 退出。
// 运行：node coalesce/verify.mjs   （或在 coalesce 目录 node verify.mjs）
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

import {
  buildQueryKey,
  collectDiscriminants,
  createQueryCoalescer,
  CoalesceTimeoutError,
  TenantIsolationError,
} from './src/coalesce.mjs';
import { createReuseIndex } from './src/reuse.mjs';
import { createCache } from '../cache/src/cache.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const API = 'GET /api/orders';
const checks = [];
const metrics = {};

async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail ?? null });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'object' ? JSON.stringify(detail) : detail}` : ''}`);
  } catch (err) {
    checks.push({ name, ok: false, error: err.message });
    console.error(`  ✗ ${name}\n    ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}
function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

async function main() {
  console.log('coalesce 事故修复验证');

  // 1. AST 自动键：租户维度完整覆盖
  await check('AST 键覆盖租户且两租户不同键', () => {
    const q1 = { tenantId: 't1', userId: 'u1', status: 'paid', page: 1 };
    const q2 = { ...q1, tenantId: 't2' };
    const k1 = buildQueryKey(API, q1);
    const k2 = buildQueryKey(API, q2);
    assert.notEqual(k1, k2);
    const fields = collectDiscriminants(q1);
    assert.ok(fields.includes('tenantId'));
    metrics.discriminantFields = fields;
    return { keyT1Preview: k1.slice(0, 80), fields };
  });

  await check('区分性字段集合等于 AST 全部条件字段，逐字段改值键必变', () => {
    const base = { tenantId: 't1', userId: 'u1', status: 'paid', page: 1, opt: { channel: 'app' } };
    const baseKey = buildQueryKey(API, base);
    for (const f of collectDiscriminants(base)) {
      const mutated = JSON.parse(JSON.stringify(base));
      // 按路径改一个叶子值
      const parts = f.replace(/\[(\d+)\]/g, '.$1').split('.');
      let node = mutated;
      for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]];
      const last = parts.at(-1);
      node[last] = typeof node[last] === 'number' ? node[last] + 1 : `${node[last]}-x`;
      assert.notEqual(buildQueryKey(API, mutated), baseKey, `字段 ${f} 变化后键未变`);
    }
    return { fieldsChecked: collectDiscriminants(base).length };
  });

  // 2. 合并键与缓存键同一份构造 + 60s TTL 租户隔离
  await check('缓存键复用同一构造，60s 窗口租户隔离', async () => {
    const cl = makeClock();
    const cache = createCache({ ttlMs: 60_000, now: cl.now });
    const q1 = { tenantId: 't1', userId: 'u1', status: 'paid', page: 1 };
    const q2 = { ...q1, tenantId: 't2' };
    assert.equal(cache.queryKey(API, q1), buildQueryKey(API, q1));
    const loads = [];
    const v1 = await cache.getQuery(API, q1, async () => { loads.push('t1'); return ['O-t1']; });
    const v1b = await cache.getQuery(API, q1, async () => { loads.push('t1b'); return ['O-t1-bug']; });
    const v2 = await cache.getQuery(API, q2, async () => { loads.push('t2'); return ['O-t2']; });
    assert.deepEqual(v1, ['O-t1']);
    assert.deepEqual(v1b, ['O-t1']);
    assert.deepEqual(v2, ['O-t2']);
    cl.tick(61_000);
    const v1c = await cache.getQuery(API, q1, async () => { loads.push('t1-refresh'); return ['O-t1-new']; });
    assert.deepEqual(v1c, ['O-t1-new']);
    assert.deepEqual(loads, ['t1', 't2', 't1-refresh']);
    metrics.cacheLoads = loads;
    return { loads, ttlMs: 60_000 };
  });

  // 3. 并发合并 + 全量留痕 + 反查 + 保留期
  await check('并发三请求合并为一次真实调用，反查得到全部等待者', async () => {
    const cl = makeClock();
    const c = createQueryCoalescer({ now: cl.now, retentionMs: 60_000 });
    const idx = c.reuse;
    let calls = 0;
    const fn = async () => { calls++; await sleep(5); return 'orders'; };
    const [a, b, d] = await Promise.all([
      c.run({ id: 'L', api: API, query: { tenantId: 't1', userId: 'u1' }, fn }),
      c.run({ id: 'W1', api: API, query: { tenantId: 't1', userId: 'u1' }, fn }),
      c.run({ id: 'W2', api: API, query: { tenantId: 't1', userId: 'u1' }, fn }),
    ]);
    assert.equal(calls, 1);
    assert.deepEqual([a, b, d], ['orders', 'orders', 'orders']);
    const waiters = c.reusedBy('L').map((r) => r.id).sort();
    assert.deepEqual(waiters, ['W1', 'W2']);
    assert.equal(c.reusedFrom('W1').id, 'L');
    assert.equal(idx.size, 3);
    metrics.merge = { downstreamCalls: calls, waiters: waiters.length };
    return { downstreamCalls: calls, reverseLookup: waiters };
  });

  await check('复用关系按排查窗口保留，过期可清除', () => {
    const cl = makeClock();
    const idx = createReuseIndex({ investigationWindowMs: 3600_000, now: cl.now });
    idx.recordRequest({ id: 'L', role: 'leader' });
    idx.recordRequest({ id: 'W', role: 'waiter' });
    idx.recordReuse({ leaderId: 'L', waiterId: 'W' });
    assert.equal(idx.reusedBy('L').length, 1);
    cl.tick(3600_001);
    assert.equal(idx.reusedBy('L').length, 0);
    assert.equal(idx.relations().length, 0);
    return { retentionMs: 3600_000 };
  });

  // 4. 超时角色区分
  await check('等待者超时：role=waiter 直接返回且不发请求，发起者仍成功', async () => {
    const c = createQueryCoalescer();
    const gate = deferred();
    let waiterFn = 0;
    const lp = c.run({ id: 'L', api: API, query: { tenantId: 't9' }, leaderAttempts: 1, leaderTimeoutMs: 5000, fn: () => gate.promise });
    const wp = c.run({ id: 'W', api: API, query: { tenantId: 't9' }, waiterTimeoutMs: 15, fn: async () => { waiterFn++; } });
    await assert.rejects(wp, (e) => e instanceof CoalesceTimeoutError && e.role === 'waiter');
    assert.equal(waiterFn, 0);
    gate.resolve('leader-ok');
    assert.equal(await lp, 'leader-ok');
    metrics.waiterTimeout = { role: 'waiter', waiterFnCalls: waiterFn };
    return { role: 'waiter', waiterFnCalls: waiterFn };
  });

  await check('发起者超时：重试一次后成功，错误角色为 leader', async () => {
    const c = createQueryCoalescer({ sleep: async () => {} });
    let calls = 0;
    const v = await c.run({
      id: 'L', api: API, query: { tenantId: 't9' },
      leaderAttempts: 2, leaderTimeoutMs: 20,
      fn: async () => { calls++; if (calls === 1) return new Promise(() => {}); return 'recovered'; },
    });
    assert.equal(v, 'recovered');
    assert.equal(calls, 2);
    assert.equal(c.stats.leaderRetries, 1);
    assert.equal(c.stats.leaderTimeouts, 1);
    return { downstreamAttempts: calls, retries: c.stats.leaderRetries };
  });

  // 5. 错误传播：等待者自重试一次
  await check('领导者失败后等待者独立重试一次并成功', async () => {
    const c = createQueryCoalescer();
    let leaderCalls = 0;
    let waiterCalls = 0;
    const lp = c.run({
      id: 'L', api: API, query: { tenantId: 't8', userId: 'u8' }, leaderAttempts: 1,
      fn: async () => { leaderCalls++; throw Object.assign(new Error('leader downstream 503'), { status: 503 }); },
    });
    const wp = c.run({
      id: 'W', api: API, query: { tenantId: 't8', userId: 'u8' },
      fn: async () => { waiterCalls++; return 'waiter-own-success'; },
    });
    await assert.rejects(lp, /503/);
    assert.equal(await wp, 'waiter-own-success');
    assert.equal(leaderCalls, 1);
    assert.equal(waiterCalls, 1);
    assert.equal(c.reuse.get('W').outcome, 'waiter-retry-ok');
    return { leaderCalls, waiterCalls, outcome: c.reuse.get('W').outcome };
  });

  // 6. 合并层租户守卫（反例闭环）
  await check('合并层租户校验：同键异租户默认隔离执行并记违规；reject 模式拒绝', async () => {
    const c = createQueryCoalescer();
    const lp = c.run({ id: 'L', key: 'k', tenant: 't1', leaderAttempts: 1, fn: async () => 't1' });
    const wp = c.run({ id: 'W', key: 'k', tenant: 't2', fn: async () => 't2-isolated' });
    assert.equal(await lp, 't1');
    assert.equal(await wp, 't2-isolated');
    assert.equal(c.violations().length, 1);
    assert.equal(c.stats.tenantViolations, 1);

    const c2 = createQueryCoalescer({ onTenantMismatch: 'reject' });
    const lp2 = c2.run({ id: 'L2', key: 'k2', tenant: 't1', leaderAttempts: 1, fn: async () => 't1' });
    let called = 0;
    const wp2 = c2.run({ id: 'W2', key: 'k2', tenant: 't2', fn: async () => { called++; return 'x'; } });
    await assert.rejects(wp2, (e) => e instanceof TenantIsolationError && e.code === 'TENANT_MISMATCH');
    await lp2;
    assert.equal(called, 0);
    return { violations: c.violations().length, rejectModeCalled: called };
  });

  // 7. 旧缺陷构造的对照演示
  await check('对照：接口名-only 旧键跨租户碰撞，AST 键不碰撞', () => {
    const oldKey = (api) => api; // 事故中的缓存/合并键构造：维度缺失
    const q1 = { tenantId: 't1', userId: 'u1' };
    const q2 = { tenantId: 't2', userId: 'u2' };
    assert.equal(oldKey(API), oldKey(API));
    assert.notEqual(buildQueryKey(API, q1), buildQueryKey(API, q2));
    return { oldKeyCollides: true, newKeyIsolated: true };
  });

  const passed = checks.filter((c) => c.ok).length;
  const result = {
    generatedAt: new Date().toISOString(),
    module: 'coalesce',
    scenario: 'two-tenant order-page cross-talk incident',
    totalChecks: checks.length,
    passed,
    failed: checks.length - passed,
    metrics,
    checks,
  };
  writeFileSync(join(HERE, 'verification-results.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(`\n${passed}/${checks.length} 项验证通过；结果已写入 coalesce/verification-results.json`);
  if (process.exitCode) process.exit(process.exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
