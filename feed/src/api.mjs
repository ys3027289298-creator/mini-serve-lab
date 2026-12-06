// 比价站商品馈送 API（组合层）：把加固后的游标分页、表统计近似总数、
// 按来源限流、链接去会话参数拼成一个可直接调用的请求处理器。
//
// 不依赖 node:http：handle(req) 接收普通请求对象
//   req = { method='GET', url='/products?cursor=...&limit=20', headers={...}, ip }
// 返回 { status, headers, body }，测试与 verify 直接调用；
// 包一层 node:http 即可对外服务（见 README 的接线示例）。

import { canonicalPublicUrl, stripSessionParams, stripPathSession } from '../../link/src/link.mjs';
import { sourceRateLimitMiddleware } from '../../ratelimit/src/source-ratelimit.mjs';

export class FeedCursorError extends Error {
  constructor(code, message, { status = 400, key = null } = {}) {
    super(message);
    this.name = 'FeedCursorError';
    this.code = code;
    this.status = status;
    this.key = key;
  }
}

// 对外商品投影：不暴露内部字段；库存/价格是比价站需要的业务字段。
function project(p) {
  return {
    id: p.id,
    sku: p.sku ?? null,
    name: p.name,
    category: p.category ?? null,
    price: p.price,
    stock: p.stock,
    status: p.status ?? 'on_sale',
    createdAt: p.createdAt,
  };
}

function parseRequestUrl(req) {
  const raw = req?.url ?? '/';
  const u = new URL(raw.startsWith('http') ? raw : `http://feed.local${raw.startsWith('/') ? '' : '/'}${raw}`);
  return u;
}

export function createFeedAPI({ store, limiter = null, linkBase = 'https://api.shop.example', now = () => Date.now() } = {}) {
  if (!store) throw new Error('createFeedAPI: store 必填');
  const rateGuard = limiter ? sourceRateLimitMiddleware(limiter) : null;

  // 核心列表逻辑（也可被遍历器直接调用，绕过 HTTP 包装）。
  function list({ cursor = null, limit = 20 } = {}) {
    const page = store.cursorPage({ cursor, limit });
    if (!page.ok) {
      const status = page.error.code === 'CURSOR_INVALID' ? 410 : 400;
      throw new FeedCursorError(page.error.code, page.error.message, { status, key: page.error.key ?? null });
    }
    const estimate = store.totalEstimate();
    const nextUrl = page.nextCursor
      ? canonicalPublicUrl(`${linkBase}/products`, { limit, cursor: page.nextCursor })
      : null;
    const selfUrl = canonicalPublicUrl(`${linkBase}/products`, { limit, ...(cursor ? { cursor } : {}) });
    const firstUrl = canonicalPublicUrl(`${linkBase}/products`, { limit });

    return {
      ok: true,
      items: page.items.map(project),
      limit,
      count: page.items.length,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      // 总数：近似值，显式标注估算与来源（比价站仍可据此判断进度，
      // 但抓完与否以 nextCursor === null 为准）。
      total: estimate.total,
      totalEstimated: true,
      totalSource: estimate.source,
      totalDensity: estimate.density ?? null,
      links: {
        self: selfUrl,
        first: firstUrl,
        next: nextUrl,
      },
      serverTime: now(),
    };
  }

  // 首页/入口：生成的链接必须去掉会话参数。
  function home({ sessionId = null, category = null } = {}) {
    const entryParams = { ...(category ? { category } : {}) };
    // 模拟渲染上下文里带了会话标识（旧实现会把它拼进链接）。
    const rawHome = sessionId
      ? `${linkBase}/?sid=${encodeURIComponent(sessionId)}${category ? `&category=${encodeURIComponent(category)}` : ''}`
      : `${linkBase}/`;
    const cleaned = stripSessionParams(rawHome);
    return {
      ok: true,
      path: cleaned.pathname,
      links: {
        home: canonicalPublicUrl(`${linkBase}/`, entryParams),
        products: canonicalPublicUrl(`${linkBase}/products`, entryParams),
        feed: canonicalPublicUrl(`${linkBase}/feed/products`, entryParams),
      },
      removedSessionParams: cleaned.removed,
    };
  }

  // 模拟 middleware 链的 ctx 形状，复用仓库的限流中间件。
  async function handle(req) {
    const ctx = { req, res: {} };
    if (rateGuard) {
      await rateGuard(ctx, async () => { /* 放行后继续路由 */ });
      if (ctx.res.sent) return ctx.res; // 429 等终态响应
    }
    const rateHeaders = ctx.rateLimit
      ? {
          'X-RateLimit-Limit': String(limiter.limit),
          'X-RateLimit-Remaining': String(ctx.rateLimit.remaining),
          'X-RateLimit-Source': ctx.rateLimit.source,
          'X-RateLimit-Scope': 'source',
        }
      : {};

    try {
      const u = parseRequestUrl(req);
      // 路径里的 ;jsessionid= 等矩阵会话段先剥掉再路由。
      const pathname = stripPathSession(u.pathname);
      const method = (req.method ?? 'GET').toUpperCase();

      if (method !== 'GET') {
        return { status: 405, headers: { 'Content-Type': 'application/json', ...rateHeaders }, body: { ok: false, error: 'METHOD_NOT_ALLOWED' } };
      }

      if (pathname === '/' || pathname === '/home' || pathname === '/index.html') {
        const body = home({ sessionId: u.searchParams.get('sid') ?? req.sessionId ?? null, category: u.searchParams.get('category') });
        // 入站首页 URL 上携带的会话参数（含 ;jsessionid 之外的查询串形态）同样要净化，
        // 并把剥离结果合并进诊断报告（按参数名去重）。
        const incoming = stripSessionParams(req.url ?? '/');
        const known = new Set(body.removedSessionParams.map((r) => r.key.toLowerCase()));
        for (const r of incoming.removed) {
          if (!known.has(r.key.toLowerCase())) {
            body.removedSessionParams.push(r);
            known.add(r.key.toLowerCase());
          }
        }
        return { status: 200, headers: { 'Content-Type': 'application/json', ...rateHeaders }, body };
      }

      if (pathname === '/products' || pathname === '/api/products' || pathname === '/feed/products') {
        const cursor = u.searchParams.get('cursor');
        const limit = Number(u.searchParams.get('limit') ?? 20);
        const body = list({ cursor, limit: Number.isFinite(limit) ? limit : 20 });
        return { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...rateHeaders }, body };
      }

      return { status: 404, headers: { 'Content-Type': 'application/json', ...rateHeaders }, body: { ok: false, error: 'NOT_FOUND', path: pathname } };
    } catch (err) {
      if (err instanceof FeedCursorError) {
        return {
          status: err.status,
          headers: { 'Content-Type': 'application/json', ...rateHeaders },
          body: { ok: false, error: err.code, message: err.message, cursorKey: err.key ?? null },
        };
      }
      throw err;
    }
  }

  return { handle, list, home };
}

// 参考抓取遍历器：跟随 nextCursor 抓完全部页。
// 遇到 CURSOR_INVALID 时【不静默从头】：
//   mode='fail'（默认）：把失效抛给调用方，由抓取任务记录并决定开新的一轮；
//   mode='restart'：显式开启新一轮（restarts 计数 + invalid 记录），
//                   新一轮从 cursor=null 开始，行为可观测、可对账。
export async function traverseFeed(api, { mode = 'fail', maxPages = 10000, onEvent = null, initialCursor = null } = {}) {
  let cursor = initialCursor;
  const ids = [];
  const pages = [];
  const invalid = [];
  let restarts = 0;

  for (let p = 0; p < maxPages; p += 1) {
    let page;
    try {
      page = api.list({ cursor, limit: 50 });
    } catch (err) {
      if (err instanceof FeedCursorError && err.code === 'CURSOR_INVALID') {
        invalid.push({ cursor, code: err.code, key: err.key });
        onEvent?.({ type: 'cursor-invalid', cursor, key: err.key });
        if (mode === 'restart') {
          restarts += 1;
          cursor = null;
          onEvent?.({ type: 'explicit-restart', restarts });
          continue;
        }
        throw err;
      }
      throw err;
    }
    ids.push(...page.items.map((it) => it.id));
    pages.push({ page: p, count: page.items.length, nextCursor: page.nextCursor });
    onEvent?.({ type: 'page', page: p, count: page.items.length });
    if (!page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }

  return { ids, uniqueIds: [...new Set(ids)], pages, restarts, invalid };
}
