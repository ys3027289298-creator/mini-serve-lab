
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChain, orderIssues, dedupe, deriveDeps, topoSort } from '../src/filter.mjs';

test('顺序执行', async () => {
  const c = createChain();
  const order = [];
  c.use(() => { order.push(1); });
  c.use(() => { order.push(2); });
  await c.run({});
  assert.deepEqual(order, [1, 2]);
});
test('返回 false 短路', async () => {
  const c = createChain();
  c.use(() => false);
  c.use(() => { throw new Error('不该到这一步'); });
  const r = await c.run({});
  assert.equal(r.ok, false);
  assert.equal(r.stopped, 'f0');
});
test('异常被捕获', async () => {
  const c = createChain();
  c.use(() => { throw new Error('boom'); });
  const r = await c.run({});
  assert.equal(r.error, 'boom');
});
test('上下文透传', async () => {
  const c = createChain();
  c.use((ctx) => { ctx.a = 1; });
  const r = await c.run({});
  assert.equal(r.ctx.a, 1);
});
test('异步过滤器', async () => {
  const c = createChain();
  c.use(async () => { await new Promise((r) => setTimeout(r, 5)); return true; });
  assert.equal((await c.run({})).ok, true);
});
test('长度统计', () => {
  const c = createChain();
  c.use(() => {}); c.use(() => {});
  assert.equal(c.length, 2);
});
test('顺序问题被指出', () => {
  const f = [function auth() {}, function parse() {}];
  const issues = orderIssues(['auth', 'parse'], { auth: ['parse'] });
  assert.equal(issues[0].shouldFollow, 'parse');
});
test('顺序正确无问题', () => {
  assert.deepEqual(orderIssues(['parse', 'auth'], { auth: ['parse'] }), []);
});
test('去重', () => {
  const a = function x() {}, b = function x() {}, c = function y() {};
  const r = dedupe([a, b, c]);
  assert.equal(r.out.length, 2);
  assert.deepEqual(r.dup, ['x']);
});

// —— 上线事故的三个修复 ——

// 场景过滤器：鉴权写 identity，参数解析写 params，限流读这两者
const makeFilters = (log) => ({
  auth: [() => { log.push('auth'); return true; }, { name: 'auth', reads: ['headers'], writes: ['identity'], critical: true }],
  parse: [() => { log.push('parse'); }, { name: 'parse', reads: ['body'], writes: ['params'] }],
  ratelimit: [() => { log.push('ratelimit'); }, { name: 'ratelimit', reads: ['identity', 'params'], writes: ['quota'] }],
});

test('顺序由读写依赖推导，与注册顺序无关', async () => {
  const run = async (names) => {
    const log = [];
    const f = makeFilters(log);
    const c = createChain();
    for (const n of names) c.use(...f[n]);
    const r = await c.run({});
    assert.equal(r.ok, true);
    return log;
  };
  // 三种注册顺序，执行链相同：auth/parse 平级按名字定序，都在 ratelimit 前
  assert.deepEqual(await run(['ratelimit', 'parse', 'auth']), ['auth', 'parse', 'ratelimit']);
  assert.deepEqual(await run(['auth', 'parse', 'ratelimit']), ['auth', 'parse', 'ratelimit']);
  assert.deepEqual(await run(['parse', 'ratelimit', 'auth']), ['auth', 'parse', 'ratelimit']);
});

test('鉴权拒绝后参数解析和限流不再执行，原因交给错误处理', async () => {
  const log = [];
  const errors = [];
  const c = createChain({ onError: (o) => errors.push(o) });
  c.use(() => false, { name: 'auth', reads: ['headers'], writes: ['identity'], critical: true });
  c.use(() => { log.push('parse'); }, { name: 'parse', reads: ['body'], writes: ['params'] });
  c.use(() => { log.push('ratelimit'); }, { name: 'ratelimit', reads: ['identity', 'params'] });
  const r = await c.run({});
  assert.equal(r.ok, false);
  assert.equal(r.stopped, 'auth');
  assert.deepEqual(log, []); // parse/ratelimit 一步都没跑
  assert.equal(errors.length, 1);
  assert.equal(errors[0].kind, 'reject');
  assert.equal(errors[0].filter, undefined);
  assert.match(errors[0].reason, /auth/);
});

test('短路终止点：有清理就走完清理阶段，再进错误处理', async () => {
  const seq = [];
  const c = createChain({ onError: () => seq.push('errorHandler') });
  c.use(() => { seq.push('acquire'); }, {
    name: 'acquire', writes: ['conn'],
    cleanup: () => seq.push('cleanup'),
  });
  c.use((ctx) => ({ reject: '未登录' }), { name: 'auth', reads: ['conn'], critical: true });
  c.use(() => { seq.push('ratelimit'); }, { name: 'ratelimit', reads: ['conn'] });
  const r = await c.run({});
  assert.equal(r.ok, false);
  assert.equal(r.reason, '未登录');
  // 拒绝 -> 清理已执行者 -> 错误处理；ratelimit 不执行
  assert.deepEqual(seq, ['acquire', 'cleanup', 'errorHandler']);
});

test('异常默认 fail-closed：整条链失败，不会被吞成成功', async () => {
  const errors = [];
  const log = [];
  const c = createChain({ onError: (o) => errors.push(o) });
  c.use(() => { throw new Error('store down'); }, { name: 'session', writes: ['session'], critical: true });
  c.use(() => { log.push('handler'); }, { name: 'handler', reads: ['session'] });
  const r = await c.run({});
  assert.equal(r.ok, false);
  assert.equal(r.error, 'store down');
  assert.deepEqual(log, []); // 后面的过滤器一步都没跑
  assert.equal(errors[0].kind, 'error');
  assert.equal(errors[0].filter, 'session');
});

test('显式声明 onError:continue 的非安全过滤器才允许跳过异常', async () => {
  const c = createChain();
  c.use(() => { throw new Error('metrics down'); }, { name: 'metrics', onError: 'continue' });
  c.use(() => {}, { name: 'handler' });
  const r = await c.run({});
  assert.equal(r.ok, true);
  const m = r.trace.find((t) => t.name === 'metrics');
  assert.equal(m.result, 'error');
  assert.equal(m.continued, true);
});

test('同一串请求重放两次，执行链一致', async () => {
  const c = createChain();
  const f = makeFilters([]);
  for (const n of ['ratelimit', 'parse', 'auth']) c.use(...f[n]);
  const names = (r) => r.trace.map((t) => `${t.name}:${t.result}`);
  const r1 = await c.run({});
  const r2 = await c.run({});
  assert.deepEqual(names(r1), names(r2));
  assert.deepEqual(c.plan().order.map((e) => e.name), ['auth', 'parse', 'ratelimit']);
});

test('deriveDeps：写者先于读者，写-写冲突按名字定序并记录', () => {
  const { edges, conflicts } = deriveDeps([
    { name: 'ratelimit', reads: ['identity'], writes: ['quota'] },
    { name: 'auth', reads: [], writes: ['identity'] },
    { name: 'audit', reads: [], writes: ['quota'] },
  ]);
  assert.ok(edges.get('ratelimit').has('auth'));   // 写->读
  assert.ok(edges.get('ratelimit').has('audit'));  // 写-写：audit < ratelimit
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].resources, ['quota']);
});

test('topoSort：依赖环直接报错', () => {
  const decls = [
    { name: 'a', reads: ['x'], writes: ['y'] },
    { name: 'b', reads: ['y'], writes: ['x'] },
  ];
  assert.throws(() => topoSort(decls), /环/);
});

test('重名过滤器注册即报错', () => {
  const c = createChain();
  c.use(() => {}, { name: 'auth' });
  assert.throws(() => c.use(() => {}, { name: 'auth' }), /重复/);
});
