
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChain } from '../src/middleware.mjs';
import {
  LOG_FIELDS,
  splitLogger,
  wrapChain,
  bodyParser,
  auth,
  business,
  cacheHit,
  countMissing,
} from '../src/logger.mjs';

const mkCtx = (req) => ({
  req: { method: 'POST', path: '/x', ...req },
  res: { status: 0, body: null, sent: false },
  state: {},
});

const authReq = () => ({ headers: { authorization: 'Bearer u-1' }, body: { k: 1 } });
const anonReq = () => ({ body: { k: 1 } });

function buildSplitChain(sink) {
  const c = createChain();
  c.use(splitLogger(sink));
  c.use(bodyParser);
  c.use(auth);
  c.use(business);
  return c;
}

function buildWrappedChain(sink) {
  const c = createChain();
  c.use(bodyParser);
  c.use(auth);
  c.use(business);
  return wrapChain(c, sink);
}

// --- 实现 A：两段钩子 -------------------------------------------------------

test('split: 正常请求，进入段记原始请求、离开段补用户与耗时', async () => {
  const sink = [];
  await buildSplitChain(sink).handle(mkCtx(authReq()));
  const e = sink[0];
  assert.deepEqual(Object.keys(e), LOG_FIELDS); // 字段集合固定
  assert.equal(e.method, 'POST');
  assert.equal(e.path, '/x');
  assert.equal(e.userId, 'u-1');
  assert.equal(e.status, 200);
  assert.equal(e.error, null);
  assert.equal(e.shortCircuited, false);
  assert.equal(typeof e.durationMs, 'number');
  assert.equal(typeof e.startedAt, 'number');
});

test('split: 鉴权抛异常，finally 中离开钩子仍执行，日志不残缺', async () => {
  const sink = [];
  const res = await buildSplitChain(sink).handle(mkCtx(anonReq()));
  assert.equal(res.status, 401); // 链的错误处理照常生效
  const e = sink[0];
  assert.equal(e.userId, null); // 用户信息确实没解析出来
  assert.equal(e.error, 'unauthorized');
  assert.equal(e.status, 401);
  assert.equal(typeof e.durationMs, 'number'); // 耗时仍被记录
});

test('split: 缓存短路，响应已发出则只记耗时，标记 shortCircuited', async () => {
  const sink = [];
  const c = createChain();
  c.use(splitLogger(sink));
  c.use(cacheHit); // 不调 next，鉴权与业务都不执行
  c.use(auth);
  c.use(business);
  const res = await c.handle(mkCtx(anonReq()));
  assert.equal(res.sent, true);
  const e = sink[0];
  assert.equal(e.shortCircuited, true);
  assert.equal(e.userId, null);
  assert.equal(e.status, 200);
  assert.equal(typeof e.durationMs, 'number');
  assert.equal(e.error, null);
});

test('split: 同一请求重放两次，日志字段集合与非时序字段一致', async () => {
  const sinkA = [];
  const sinkB = [];
  await buildSplitChain(sinkA).handle(mkCtx(authReq()));
  await buildSplitChain(sinkB).handle(mkCtx(authReq()));
  assert.deepEqual(Object.keys(sinkA[0]), Object.keys(sinkB[0]));
  const stripTiming = (e) => {
    const { startedAt, durationMs, ...rest } = e;
    return rest;
  };
  assert.deepEqual(stripTiming(sinkA[0]), stripTiming(sinkB[0]));
});

test('split: 日志条目挂到 ctx.log，内层中间件可记录中间状态', async () => {
  const sink = [];
  const c = createChain();
  c.use(splitLogger(sink));
  c.use(bodyParser);
  c.use(async (ctx, next) => {
    ctx.log.bodyParsedAt = Date.now(); // 进入段已建好条目，可打中间标记
    await next();
  });
  c.use(auth);
  c.use(business);
  await c.handle(mkCtx(authReq()));
  assert.equal(typeof sink[0].bodyParsedAt, 'number');
});

// --- 实现 B：整链包装 -------------------------------------------------------

test('wrap: 正常 / 未授权 / 短路三场景字段同样齐全', async () => {
  // 正常
  const ok = [];
  await buildWrappedChain(ok).handle(mkCtx(authReq()));
  assert.equal(ok[0].userId, 'u-1');
  assert.equal(ok[0].status, 200);

  // 未授权（链内部捕获异常，包装层从 ctx.error 补 error 字段）
  const denied = [];
  const res = await buildWrappedChain(denied).handle(mkCtx(anonReq()));
  assert.equal(res.status, 401);
  assert.equal(denied[0].error, 'unauthorized');
  assert.equal(denied[0].userId, null);
  assert.equal(typeof denied[0].durationMs, 'number');

  // 短路
  const hit = [];
  const shortC = createChain();
  shortC.use(cacheHit);
  shortC.use(auth);
  wrapChain(shortC, hit);
  await shortC.handle(mkCtx(anonReq()));
  assert.equal(hit[0].shortCircuited, true);
  assert.equal(typeof hit[0].durationMs, 'number');
});

test('wrap: 包装层不进入链内部，无法提供中间状态挂载点', async () => {
  const c = createChain();
  let sawLogHandle = false;
  c.use(bodyParser);
  c.use(async (ctx, next) => {
    sawLogHandle = ctx.log !== undefined; // 链内执行到这里时 ctx 上没有日志句柄
    await next();
  });
  c.use(auth);
  c.use(business);
  wrapChain(c, []);
  await c.handle(mkCtx(authReq()));
  assert.equal(sawLogHandle, false);
});

// --- 两种实现按漏记字段数对比 ----------------------------------------------

test('漏记字段计数：公共字段集上两者均为 0，平分；含中间状态字段时包装法漏记', async () => {
  const scenarios = [
    { name: '正常请求', req: authReq(), authenticated: true, failed: false },
    { name: '未授权', req: anonReq(), authenticated: false, failed: true },
  ];

  const run = (builder) => {
    const sink = [];
    return { sink, chain: builder(sink) };
  };

  let splitMissing = 0;
  let wrapMissing = 0;
  for (const s of scenarios) {
    const a = run(buildSplitChain);
    await a.chain.handle(mkCtx(s.req));
    splitMissing += countMissing(a.sink[0], s);

    const b = run(buildWrappedChain);
    await b.chain.handle(mkCtx(s.req));
    wrapMissing += countMissing(b.sink[0], s);
  }
  assert.equal(splitMissing, 0);
  assert.equal(wrapMissing, 0); // 公共字段集上打平

  // 若把“中间状态标记”列为要求字段：split 可记、wrap 结构上记不到
  const splitSink = [];
  const c = createChain();
  c.use(splitLogger(splitSink));
  c.use(bodyParser);
  c.use(async (ctx, next) => { ctx.log.bodyParsedAt = 1; await next(); });
  c.use(auth);
  c.use(business);
  await c.handle(mkCtx(authReq()));
  const wrapSink = [];
  await buildWrappedChain(wrapSink).handle(mkCtx(authReq()));
  const splitCan = splitSink[0].bodyParsedAt !== undefined ? 0 : 1;
  const wrapCan = wrapSink[0].bodyParsedAt !== undefined ? 0 : 1;
  assert.equal(splitCan, 0);
  assert.equal(wrapCan, 1); // 排序依据：split(0) < wrap(1)，选两段钩子
});
