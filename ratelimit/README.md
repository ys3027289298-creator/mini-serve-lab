# ratelimit

限流算法与**按来源**限流中间件。

`node --test` 跑自检（`ratelimit.test.mjs` 算法 10 例 +
`source-ratelimit.test.mjs` 来源分桶 12 例）。

## 算法原语（`src/ratelimit.mjs`）

- `tokenBucket({ capacity, refillPerSec, now })`：令牌桶，`take(n)` 返回
  `{ ok, left, retryAfterMs? }`，支持注入时钟。
- `slidingWindow({ limit, windowMs, now })`：滑动窗口计数。

## 按来源限流（`src/source-ratelimit.mjs`，事故修复）

事故中比价站高并发抓取打满数据库；按接口限流是全局桶，无法区分来源。
`createSourceRateLimiter` 为每个来源维护独立滑动窗口：

```js
import { createSourceRateLimiter, sourceRateLimitMiddleware, sourceKeyFromRequest } from './src/source-ratelimit.mjs';

const limiter = createSourceRateLimiter({ limit: 60, windowMs: 60_000 });
limiter.check({ headers: { 'x-source-id': 'price-spider' }, ip: '203.0.113.1' });
// -> { key:'header:price-spider', source:'price-spider', identifiedBy:'header', allowed, remaining, retryAfterMs }

// 来源识别优先级：
// 1) 请求头 x-source-id / x-partner-id / x-crawler-id / x-feed-source / x-client-id（大小写不敏感）
// 2) 无头时按 IP 兜底：req.ip -> X-Forwarded-For 首跳 -> socket.remoteAddress（去 ::ffff:）
// 3) 都没有 -> anonymous

// 与 middleware.createChain 串联；拒绝写 429 + Retry-After，且不调用 next：
chain.use(sourceRateLimitMiddleware(limiter));
```

拒绝响应体：`{ error:'RATE_LIMITED', code:'SOURCE_RATE_LIMIT', scope:'source', source, identifiedBy, retryAfterMs }`，
响应头带 `Retry-After` 与 `X-RateLimit-*`。实测 50 并发同来源、配额 5 时
5 放行 / 45 拒绝，被拒请求不触达存储层（见 `../feed/verify.mjs`）。
