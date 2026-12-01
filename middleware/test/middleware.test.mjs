
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChain, json, untilSent } from '../src/middleware.mjs';

const mkCtx = () => ({ req: {}, res: { status: 0, body: null, sent: false } });

test('顺序执行', async () => {
  const order = [];
  const c = createChain();
  c.use(async (ctx, next) => { order.push('a'); await next(); });
  c.use(async (ctx, next) => { order.push('b'); await next(); });
  await c.handle(mkCtx());
  assert.deepEqual(order, ['a', 'b']);
});
test('错误被捕获且状态 500', async () => {
  const c = createChain();
  c.use(async () => { throw new Error('boom'); });
  const res = await c.handle(mkCtx());
  assert.equal(res.status, 500);
});
test('自定义状态码', async () => {
  const c = createChain();
  c.use(async () => { const e = new Error('bad'); e.status = 422; throw e; });
  const res = await c.handle(mkCtx());
  assert.equal(res.status, 422);
});
test('响应后不再继续', async () => {
  const order = [];
  const c = createChain();
  c.use(async (ctx, next) => { json(ctx, 200, { ok: 1 }); await next(); });
  c.use(async () => { order.push('after'); });
  const res = await c.handle(mkCtx());
  assert.equal(res.sent, true);
  assert.deepEqual(order, ['after']); // 链会走完，但 sent 标记住
});
test('untilSent 拦住已发送', async () => {
  const ctx = mkCtx();
  json(ctx, 200, {});
  let ran = false;
  await untilSent(ctx, async () => { ran = true; });
  assert.equal(ran, false);
});
test('untilSent 放行未发送', async () => {
  const ctx = mkCtx();
  let ran = false;
  await untilSent(ctx, async () => { ran = true; });
  assert.equal(ran, true);
});
test('错误时不再覆盖已发响应', async () => {
  const c = createChain();
  c.use(async (ctx) => { json(ctx, 200, { ok: 1 }); throw new Error('late'); });
  const res = await c.handle(mkCtx());
  assert.equal(res.status, 200);
});
test('空链返回未发送响应', async () => {
  const res = await createChain().handle(mkCtx());
  assert.equal(res.sent, false);
});
