
import { json } from './middleware.mjs';

// ---------------------------------------------------------------------------
// 示例中间件：解析请求体、鉴权、业务、缓存短路
// 约定 ctx.state 存放跨中间件共享的信息（用户等），ctx.res.sent 标记响应已发出
// ---------------------------------------------------------------------------

export async function bodyParser(ctx, next) {
  // 只演示解析结果的挂载，真实场景从流里读
  ctx.state.body = ctx.req.body ?? null;
  await next();
}

export async function auth(ctx, next) {
  const token = ctx.req.headers?.authorization;
  if (!token) {
    const err = new Error('unauthorized');
    err.status = 401;
    throw err; // 抛异常：日志的离开钩子必须仍能在 finally 中执行
  }
  ctx.state.user = { id: token.replace(/^Bearer /, '') };
  await next();
}

export async function business(ctx) {
  json(ctx, 200, { echo: ctx.state.body, user: ctx.state.user.id });
}

// 缓存命中：直接写掉响应并短路，后续中间件不执行
export function cacheHit(ctx) {
  json(ctx, 200, { cached: true });
}

// ---------------------------------------------------------------------------
// 字段集合：同一串请求重放两次，得到的日志字段集合必须一致（确定性）
// 离开钩子按固定顺序补字段，缺失只记 null，不增删键
// ---------------------------------------------------------------------------

export const LOG_FIELDS = [
  'method',
  'path',
  'startedAt',
  'userId', // 鉴权后才有；未授权 / 短路 / 异常时为 null
  'status',
  'durationMs',
  'shortCircuited',
  'error',
];

function blankEntry() {
  return Object.fromEntries(LOG_FIELDS.map((k) => [k, null]));
}

function onLeave(entry, ctx, startedAt, err) {
  // 已发出（含缓存短路）：业务字段可能为空，只补能确定的耗时与状态
  const shortCircuited = ctx.res.sent && !ctx.state.user;
  entry.userId = ctx.state.user?.id ?? null;
  entry.status = ctx.res.status || (err ? err.status || 500 : null);
  entry.durationMs = Date.now() - startedAt;
  entry.shortCircuited = shortCircuited;
  entry.error = err ? err.message : null;
}

// ---------------------------------------------------------------------------
// 实现 A：日志拆成进入 / 离开两段钩子
// 进入段记开始时间与原始请求；离开段在 finally 里补用户信息与耗时
// 灵活（进入段可挂 trace 等），但两个钩子必须成对，靠 finally 保证
// ---------------------------------------------------------------------------

export function splitLogger(sink) {
  return async function logger(ctx, next) {
    const entry = blankEntry();
    sink.push(entry);
    ctx.log = entry; // 暴露给内层中间件记录中间状态（包装法给不出这个挂载点）

    // 进入段：此时用户信息尚不存在，只记原始请求
    const startedAt = Date.now();
    entry.method = ctx.req.method ?? null;
    entry.path = ctx.req.path ?? null;
    entry.startedAt = startedAt;

    let err = null;
    try {
      await next(); // 包住解析、鉴权、业务整条内层链路
    } catch (e) {
      err = e;
      throw e; // 交给链的错误处理，日志不吞异常
    } finally {
      // 无论正常返回还是鉴权抛异常，离开钩子都执行 -> 日志不残缺
      onLeave(entry, ctx, startedAt, err);
    }
  };
}

// ---------------------------------------------------------------------------
// 实现 B：一个包装函数包住整条链，结束时统一补字段
// 简单、不存在钩子不成对的问题；但拿不到中间状态（无法在进入时扩展）
// ---------------------------------------------------------------------------

export function wrapChain(chain, sink) {
  const innerHandle = chain.handle.bind(chain);
  chain.handle = async (ctx) => {
    const entry = blankEntry();
    sink.push(entry);
    const startedAt = Date.now();
    entry.method = ctx.req.method ?? null;
    entry.path = ctx.req.path ?? null;
    entry.startedAt = startedAt;

    let err = null;
    try {
      return await innerHandle(ctx); // 链内部已捕获异常并落到 ctx.error
    } catch (e) {
      err = e;
      throw e;
    } finally {
      onLeave(entry, ctx, startedAt, err ?? ctx.error ?? null);
    }
  };
  return chain;
}

// ---------------------------------------------------------------------------
// 漏记字段计数：统计日志条目里“本应有值却为 null”的字段数
// 约定 startedAt/method/path/durationMs/status 为任何请求都应有的基础字段；
// userId 仅在鉴权成功后才应有，短路/未授权不算漏记；error 仅异常时应有
// ---------------------------------------------------------------------------

export function countMissing(entry, { authenticated = false, failed = false } = {}) {
  const baseRequired = ['method', 'path', 'startedAt', 'durationMs', 'status'];
  let missing = baseRequired.filter((k) => entry[k] === null).length;
  if (authenticated && entry.userId === null) missing += 1;
  if (failed && entry.error === null) missing += 1;
  return missing;
}
