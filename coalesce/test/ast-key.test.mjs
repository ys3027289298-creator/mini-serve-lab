
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQueryKey,
  keyOf,
  collectDiscriminants,
  astFromParams,
  toQueryAst,
  extractTenant,
  canonicalStringify,
  cmpNode,
  andNode,
  orNode,
  queryNode,
} from '../src/coalesce.mjs';
import { createCache } from '../../cache/src/cache.mjs';

const API = 'GET /api/orders';

test('事故回归：租户不同的相同查询键必须不同', () => {
  const t1 = buildQueryKey(API, { tenantId: 't1', userId: 'u1', status: 'paid', page: 1 });
  const t2 = buildQueryKey(API, { tenantId: 't2', userId: 'u1', status: 'paid', page: 1 });
  assert.notEqual(t1, t2);
  assert.ok(t1.includes('t1') && t2.includes('t2'));
});

test('接口名是键的第一维度：参数相同接口不同键不同', () => {
  const q = { tenantId: 't1', id: 'O1' };
  assert.notEqual(buildQueryKey('GET /api/orders', q), buildQueryKey('GET /api/refunds', q));
});

test('对象键顺序不影响键（含嵌套）', () => {
  const a = { tenantId: 't1', filter: { status: 'paid', channel: 'app' }, page: 1 };
  const b = { page: 1, filter: { channel: 'app', status: 'paid' }, tenantId: 't1' };
  assert.equal(buildQueryKey(API, a), buildQueryKey(API, b));
});

test('AST 自动采集全部区分性字段，无需人工清单', () => {
  const ast = astFromParams({ tenantId: 't1', userId: 'u1', filter: { status: 'paid' }, tags: ['a', 'b'] });
  const fields = collectDiscriminants(ast);
  assert.deepEqual(fields, ['filter.status', 'tags', 'tenantId', 'userId']);
  // 租户这一最高维度在集合里
  assert.ok(fields.includes('tenantId'));
});

test('手写的 and/or/not 嵌套 AST 中每个条件字段都被采集且进入键', () => {
  const ast = queryNode(andNode([
    cmpNode('tenantId', 'eq', 't1'),
    orNode([cmpNode('status', 'eq', 'paid'), cmpNode('status', 'eq', 'shipped')]),
    { kind: 'not', expr: cmpNode('deleted', 'eq', true) },
    cmpNode('amount', 'between', [10, 100]),
  ]));
  const fields = collectDiscriminants(ast);
  for (const f of ['tenantId', 'status', 'deleted', 'amount']) assert.ok(fields.includes(f), `缺字段 ${f}`);
  const k1 = buildQueryKey(API, ast);
  const k2 = buildQueryKey(API, queryNode(andNode([
    cmpNode('tenantId', 'eq', 't1'),
    orNode([cmpNode('status', 'eq', 'paid'), cmpNode('status', 'eq', 'shipped')]),
    { kind: 'not', expr: cmpNode('deleted', 'eq', false) }, // 只改一个区分值
    cmpNode('amount', 'between', [10, 100]),
  ])));
  assert.notEqual(k1, k2);
});

test('不变量：AST 中任一区分字段的值改变，键必改变', () => {
  const base = { tenantId: 't1', userId: 'u1', status: 'paid', page: 2, nested: { x: 1 } };
  const baseKey = buildQueryKey(API, base);
  const mutations = [
    { tenantId: 't2' }, { userId: 'u2' }, { status: 'done' }, { page: 3 }, { nested: { x: 2 } },
  ];
  for (const patch of mutations) {
    const mutated = { ...base, ...patch, nested: patch.nested ?? base.nested };
    assert.notEqual(buildQueryKey(API, mutated), baseKey, `改动 ${JSON.stringify(patch)} 后键未变`);
  }
});

test('同一逻辑查询用参数对象或等价 AST 构造得到同一键', () => {
  const params = { tenantId: 't1', status: 'paid' };
  const viaParams = buildQueryKey(API, params);
  const viaAst = buildQueryKey(API, astFromParams(params));
  assert.equal(viaAst, viaParams);
  assert.equal(buildQueryKey(API, toQueryAst(params)), viaParams);
});

test('查询串也能解析成 AST 并生成稳定键', () => {
  const k1 = buildQueryKey(API, 'tenantId=t1&status=paid&page=1');
  const k2 = buildQueryKey(API, 'page=1&status=paid&tenantId=t1');
  assert.equal(k1, k2);
  assert.notEqual(k1, buildQueryKey(API, 'tenantId=t2&status=paid&page=1'));
});

test('extractTenant 识别顶层与嵌套租户字段', () => {
  assert.deepEqual(extractTenant({ tenantId: 't1' }).value, 't1');
  assert.equal(extractTenant({ tenant: 't9' }).value, 't9');
  assert.equal(extractTenant({ ctx: { org_id: 'o2' } }).value, 'o2');
  assert.equal(extractTenant({ status: 'paid' }), null);
  assert.equal(extractTenant({ a: { tenantId: 'deep' } }).field, 'a.tenantId');
});

test('不支持的值类型 fail closed（抛错而不是漏维度）', () => {
  assert.throws(() => buildQueryKey(API, { tenantId: 't1', fn: () => {} }), /不支持/);
  assert.throws(() => canonicalStringify({ x: 1n }), /bigint|无法序列化/);
});

test('旧 keyOf 兼容：排序等价、值不同键不同、嵌套不再丢字段', () => {
  assert.equal(keyOf({ a: 1, b: 2 }), keyOf({ b: 2, a: 1 }));
  assert.notEqual(keyOf({ a: 1 }), keyOf({ a: 2 }));
  // 旧实现的白名单 replacer 会把嵌套对象序列化成 {}；新实现必须保留
  assert.ok(keyOf({ tenantId: 't1', filter: { status: 'paid' } }).includes('paid'));
  assert.notEqual(keyOf({ tenantId: 't1', filter: { status: 'paid' } }), keyOf({ tenantId: 't1', filter: { status: 'done' } }));
});

test('缓存键与合并键是同一份构造：cache.queryKey === buildQueryKey，且租户间缓存隔离', async () => {
  let t = 1_000_000;
  const clock = { now: () => t };
  const cache = createCache({ ttlMs: 60_000, now: clock.now });
  const q1 = { tenantId: 't1', userId: 'u1', status: 'all', page: 1 };
  const q2 = { ...q1, tenantId: 't2' };
  assert.equal(cache.queryKey(API, q1), buildQueryKey(API, q1));

  const loaded = [];
  const v1 = await cache.getQuery(API, q1, async () => { loaded.push('t1'); return ['t1-order']; });
  const v1again = await cache.getQuery(API, q1, async () => { loaded.push('t1-again'); return ['t1-order-2']; });
  const v2 = await cache.getQuery(API, q2, async () => { loaded.push('t2'); return ['t2-order']; });
  assert.deepEqual(v1, ['t1-order']);
  assert.deepEqual(v1again, ['t1-order']); // 60s 内命中 t1 自己的缓存
  assert.deepEqual(v2, ['t2-order']);       // t2 不会拿到 t1 的结果
  assert.deepEqual(loaded, ['t1', 't2']);

  t += 61_000; // 超过 60s TTL
  const v1Expired = await cache.getQuery(API, q1, async () => { loaded.push('t1-refresh'); return ['t1-new']; });
  assert.deepEqual(v1Expired, ['t1-new']);
  assert.deepEqual(loaded, ['t1', 't2', 't1-refresh']);
});
