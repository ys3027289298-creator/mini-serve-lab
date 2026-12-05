
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChain, orderIssues, dedupe } from '../src/filter.mjs';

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
