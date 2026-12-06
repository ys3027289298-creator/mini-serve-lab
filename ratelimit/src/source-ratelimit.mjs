// 按来源限流：限流键是「抓取来源」而不是接口。
//
// 事故：比价站抓取任务并发很高，我们的接口没有限流，数据库被打满。
// 按接口限流会让所有来源共享一个桶——一个高并发抓取方就能耗尽全站配额，
// 且无法区分来源。这里按来源标识分桶：
//   1. 请求头里的来源标识（X-Source-Id / X-Partner-Id / X-Crawler-Id ...）；
//   2. 没有标识时用来源 IP 兜底（X-Forwarded-For 首跳 / socket 地址 / req.ip）；
//   3. 两者都没有归到 anonymous 桶。
// 每个来源一个独立滑动窗口，互不影响。

import { slidingWindow } from './ratelimit.mjs';

// 来源标识请求头候选，按优先级取第一个非空值。
export const SOURCE_HEADER_CANDIDATES = [
  'x-source-id',
  'x-partner-id',
  'x-crawler-id',
  'x-feed-source',
  'x-client-id',
];

function readHeader(headers, name) {
  if (!headers) return undefined;
  // Fetch/undici 的 Headers 或类 Headers 对象
  if (typeof headers.get === 'function') {
    try {
      const v = headers.get(name);
      if (v !== null && v !== undefined && v !== '') return String(v);
    } catch { /* 落到普通对象 */ }
  }
  if (typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0];
      return v;
    }
  }
  return undefined;
}

function readIp(req) {
  if (!req) return undefined;
  if (typeof req.ip === 'string' && req.ip.trim()) return req.ip.trim();
  const xff = readHeader(req.headers, 'x-forwarded-for');
  if (xff) return String(xff).split(',')[0].trim();
  const socket = req.socket ?? req.connection;
  const addr = socket?.remoteAddress;
  if (addr) return String(addr).replace(/^::ffff:/, '');
  return undefined;
}

// 从请求中解析来源标识。返回 { key, source, identifiedBy }：
// key 是限流桶键（带前缀避免 header 值与 IP 串撞键）。
export function sourceKeyFromRequest(req) {
  for (const h of SOURCE_HEADER_CANDIDATES) {
    const v = readHeader(req?.headers, h);
    if (v && String(v).trim()) {
      const source = String(v).trim();
      return { key: `header:${source}`, source, identifiedBy: 'header', header: h };
    }
  }
  const ip = readIp(req);
  if (ip) return { key: `ip:${ip}`, source: ip, identifiedBy: 'ip' };
  return { key: 'anonymous', source: 'anonymous', identifiedBy: 'none' };
}

// 来源限流器：每个来源一个滑动窗口。
// options: { limit=60, windowMs=60000, now=()=>Date.now(), windowFactory? }
export function createSourceRateLimiter({ limit = 60, windowMs = 60_000, now = () => Date.now(), windowFactory } = {}) {
  const makeWindow = windowFactory ?? ((opts) => slidingWindow(opts));
  const buckets = new Map();

  function bucketFor(key) {
    let w = buckets.get(key);
    if (!w) {
      w = makeWindow({ limit, windowMs, now });
      buckets.set(key, w);
    }
    return w;
  }

  return {
    limit,
    windowMs,
    // 检查一次请求；返回是否放行与剩余配额、拒绝时的重试等待。
    check(req) {
      const id = sourceKeyFromRequest(req);
      const r = bucketFor(id.key).take();
      return {
        ...id,
        allowed: r.ok,
        remaining: r.left ?? 0,
        retryAfterMs: r.retryAfterMs ?? 0,
      };
    },
    // 直接按桶键取窗口（测试/观测用）
    windowFor(key) { return bucketFor(key); },
    reset(key) {
      if (key === undefined) { buckets.clear(); return; }
      buckets.delete(key);
    },
    sourceCount() { return buckets.size; },
    keys() { return [...buckets.keys()]; },
  };
}

// 适配仓库 middleware.createChain 的中间件：
// 放行则把限流结论挂到 ctx.rateLimit 并调用 next；
// 拒绝则写 429 + Retry-After，且不调用 next（请求不会到达数据库）。
export function sourceRateLimitMiddleware(limiter, { onReject } = {}) {
  return async function sourceRateLimit(ctx, next) {
    const result = limiter.check(ctx.req);
    ctx.rateLimit = result;
    if (result.allowed) {
      await next();
      return;
    }
    const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    ctx.res.status = 429;
    ctx.res.headers = {
      ...(ctx.res.headers ?? {}),
      'Retry-After': String(retryAfterSec),
      'X-RateLimit-Limit': String(limiter.limit),
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Source': result.source,
      'X-RateLimit-Scope': 'source',
    };
    ctx.res.body = onReject
      ? onReject(result)
      : {
          error: 'RATE_LIMITED',
          code: 'SOURCE_RATE_LIMIT',
          scope: 'source',
          source: result.source,
          identifiedBy: result.identifiedBy,
          retryAfterMs: result.retryAfterMs,
          retryAfterSeconds: retryAfterSec,
        };
    ctx.res.sent = true;
  };
}
