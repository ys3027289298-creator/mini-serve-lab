import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sourceKeyFromRequest,
  createSourceRateLimiter,
  sourceRateLimitMiddleware,
} from '../src/source-ratelimit.mjs';
import { createChain, json } from '../../middleware/src/middleware.mjs';

function clock() { let t = 1_000_000; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('有来源头时按头标识分桶', () => {
  const a = sourceKeyFromRequest({ headers: { 'x-source-id': 'price-spider-A' }, ip: '10.0.0.1' });
  assert.equal(a.source, 'price-spider-A');
  assert.equal(a.identifiedBy, 'header');
  assert.equal(a.key, 'header:price-spider-A');
});

test('多个候选头按优先级取第一个', () => {
  const r = sourceKeyFromRequest({ headers: { 'x-partner-id': 'P2', 'x-source-id': 'P1' } });
  assert.equal(r.source, 'P1');
  assert.equal(r.header, 'x-source-id');
});

test('头名大小写不敏感', () => {
  const r = sourceKeyFromRequest({ headers: { 'X-Source-ID': 'MixedCase' } });
  assert.equal(r.source, 'MixedCase');
});

test('没有标识头时按 IP 兜底', () => {
  const r = sourceKeyFromRequest({ headers: {}, ip: '203.0.113.9' });
  assert.equal(r.identifiedBy, 'ip');
  assert.equal(r.source, '203.0.113.9');
  assert.equal(r.key, 'ip:203.0.113.9');
});

test('X-Forwarded-For 取首跳，去掉 IPv4-mapped 前缀', () => {
  const r = sourceKeyFromRequest({ headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, socket: { remoteAddress: '::ffff:10.0.0.1' } });
  assert.equal(r.source, '203.0.113.7');
  const r2 = sourceKeyFromRequest({ headers: {}, socket: { remoteAddress: '::ffff:198.51.100.2' } });
  assert.equal(r2.source, '198.51.100.2');
});

test('头与 IP 都没有归 anonymous', () => {
  assert.equal(sourceKeyFromRequest({ headers: {} }).key, 'anonymous');
});

test('同一来源窗口内超限拒绝，给 RetryAfter', () => {
  const c = clock();
  const rl = createSourceRateLimiter({ limit: 3, windowMs: 1000, now: c.now });
  const req = { headers: { 'x-source-id': 'spider' } };
  assert.equal(rl.check(req).allowed, true);
  assert.equal(rl.check(req).allowed, true);
  assert.equal(rl.check(req).allowed, true);
  const denied = rl.check(req);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterMs > 900);
  c.tick(1001);
  assert.equal(rl.check(req).allowed, true);
});

test('按来源隔离：一个来源打满不影响另一个来源', () => {
  const c = clock();
  const rl = createSourceRateLimiter({ limit: 2, windowMs: 1000, now: c.now });
  const a = { headers: { 'x-source-id': 'A' } };
  const b = { headers: { 'x-source-id': 'B' } };
  rl.check(a); rl.check(a);
  assert.equal(rl.check(a).allowed, false);
  // B 仍有完整配额
  assert.equal(rl.check(b).allowed, true);
  assert.equal(rl.check(b).allowed, true);
  assert.equal(rl.check(b).allowed, false);
  assert.equal(rl.sourceCount(), 2);
});

test('无头请求按 IP 分桶：不同 IP 互不影响', () => {
  const rl = createSourceRateLimiter({ limit: 1, windowMs: 1000 });
  assert.equal(rl.check({ headers: {}, ip: '1.1.1.1' }).allowed, true);
  assert.equal(rl.check({ headers: {}, ip: '1.1.1.1' }).allowed, false);
  assert.equal(rl.check({ headers: {}, ip: '2.2.2.2' }).allowed, true);
});

test('限流中间件：拒绝时写 429 且不调用 next', async () => {
  const rl = createSourceRateLimiter({ limit: 1, windowMs: 60_000 });
  const mw = sourceRateLimitMiddleware(rl);
  let nextCalled = 0;
  const ctx = { req: { headers: { 'x-source-id': 'spider' } }, res: {} };
  await mw(ctx, async () => { nextCalled += 1; });
  assert.equal(ctx.res.sent, undefined); // 放行时中间件不写终态，交给下游
  assert.equal(nextCalled, 1);
  const ctx2 = { req: { headers: { 'x-source-id': 'spider' } }, res: {} };
  await mw(ctx2, async () => { nextCalled += 1; });
  assert.equal(ctx2.res.status, 429);
  assert.equal(ctx2.res.body.code, 'SOURCE_RATE_LIMIT');
  assert.equal(ctx2.res.body.source, 'spider');
  assert.equal(ctx2.res.headers['Retry-After'], '60');
  assert.equal(nextCalled, 1); // 被拒请求没有进入下游
});

test('与 middleware.createChain 串联：超限在链首拦截，业务 handler 不执行', async () => {
  const rl = createSourceRateLimiter({ limit: 1, windowMs: 60_000 });
  const chain = createChain();
  let dbHits = 0;
  chain.use(sourceRateLimitMiddleware(rl));
  chain.use(async (ctx) => { dbHits += 1; json(ctx, 200, { ok: true }); });

  const r1 = await chain.handle({ req: { headers: { 'x-source-id': 'crazy' } }, res: {} });
  assert.equal(r1.status, 200);
  const r2 = await chain.handle({ req: { headers: { 'x-source-id': 'crazy' } }, res: {} });
  assert.equal(r2.status, 429);
  assert.equal(dbHits, 1); // 只有放行的那一次打到业务/数据库
});

test('reset 清空桶', () => {
  const rl = createSourceRateLimiter({ limit: 1, windowMs: 1000 });
  const req = { headers: { 'x-source-id': 'A' } };
  rl.check(req);
  assert.equal(rl.check(req).allowed, false);
  rl.reset('header:A');
  assert.equal(rl.check(req).allowed, true);
});
