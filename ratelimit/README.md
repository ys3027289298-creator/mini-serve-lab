# ratelimit

限流算法原语，以及**按业务身份选键的两层限流**（428 张「请求过于频繁」工单的事故修复）。

`node --test` 跑全部自检（`ratelimit.test.mjs` 算法 9 例 +
`identity-ratelimit.test.mjs` 身份键两层限流 35 例）。
事故数字与机制回放：`npm run ratelimit:incident`
（等价于 `node ratelimit/scripts/incident-report.mjs`，确定性、无网络，内含不变量断言）。
设计说明见 [`INCIDENT-KEY-DESIGN.md`](./INCIDENT-KEY-DESIGN.md)。

## 算法原语（`src/ratelimit.mjs`）

- `tokenBucket({ capacity, refillPerSec, now })`：令牌桶，`take(n)` 返回
  `{ ok, left, retryAfterMs? }`，支持注入时钟。
- `slidingWindow({ limit, windowMs, now })`：滑动窗口计数。

## 身份键两层限流（`src/identity-ratelimit.mjs`，事故修复）

事故中限流键取来源地址，一栋写字楼共用一个 NAT 出口、几百人在系统眼里是一个人，
按单人设计的额度被整栋楼平摊，一个季度攒下 428 张同质工单（391 张来自同一地址）。
修复的核心不是调额度，而是**把限流键换成能唯一标识调用方的身份**，并保留粗键层兜底：

```js
import {
  createIdentityRateLimiter,
  resolveCallerKey,
  officeAddressLimit,
  identityRateLimitMiddleware,
} from './src/identity-ratelimit.mjs';

// 地址层额度按写字楼人数乘积放宽：单用户额度 × 实际人数 × 峰值比例
const office = officeAddressLimit({ perUserLimit: 1, people: 400, peakRatio: 0.1 }); // => 40 次/分

const limiter = createIdentityRateLimiter({
  // 账号层：登录用户之间隔离，每秒几次的紧窗口（拦住「一个人刷接口」）
  account: { limit: 5, windowMs: 1_000 },
  // 地址层：匿名调用总闸 + 账号农场的聚合兜底，每分钟量级的宽窗口
  address: { limit: office.limit, windowMs: 60_000 },
  now: () => Date.now(),        // 可注入时钟做确定性测试
  store,                        // 可选共享缓存存储（Redis 等），键自动加层前缀
});

limiter.check({ accountId: 'u-123', ip: '203.0.113.42' });
// 放行：{ allowed:true, scope:'account', key:'account:u-123', layers:[账号层, 地址层] }
// 拒绝：{ allowed:false, layer:'account'|'address', retryAfterMs, retryAfterSeconds, message, ... }
```

规则要点（均有测试覆盖）：

1. **选键**：`resolveCallerKey` —— 有账号（`accountId/userId/uid/ctx.account.id/ctx.user.id`）
   用 `account:<id>`；否则用来源地址 `ip:<addr>`（`req.ip` → `X-Forwarded-For` 首跳 →
   `X-Real-IP` → `socket.remoteAddress`，剥离 `::ffff:`）；都没有归 `anonymous`。
2. **两层各管一段**：账号层管正常用户间隔离（默认 5 次/秒）；地址层管匿名总闸与
   账号农场收口（默认 60 次/分；写字楼用 `officeAddressLimit` 按
   `perUserLimit × people × peakRatio` 放宽）。两层默认 `limit` 数值差约一个量级、
   窗口粒度差 60 倍。
3. **顺序固定先账号后地址**：账号层拒绝即短路返回，结果 `layer` 是第一个失败的层；
   账号层通过才查地址层。这样登录用户不会被同一出口下的楼内匿名流量在粗键层连带拖垮，
   而注册一批账号的农场仍会被同一地址的总量闸口拦住（测试：60 个农场账号 → 40 放行 /
   20 地址层拒绝；关掉地址层则 60 个全放行）。
4. **计数与缓存对齐**：`createFixedWindowCounter` 与缓存 `INCR + EXPIRE` 同构，
   计数累加、窗口条目 `resetAt = 首命中时刻 + windowMs`，TTL 对齐窗口结束；
   支持注入自定义 store（`get/set(key, entry, ttlMs)/delete`）。
5. **权衡决策**：`evaluateKeyScheme / compareKeySchemes / chooseKeyScheme`
   对 `address-only`、`account-only`、`two-layer` 三套做法各算误伤率与被绕比例，
   按 `falseInjuryWeight / bypassWeight`（「哪个更疼」）加权推荐。
6. **前端提示**：`rateLimitUserMessage` 按失败层给出稳定中文文案（账号/地址/通用），
   中间件 `identityRateLimitMiddleware` 写 `429` + `Retry-After` + `X-RateLimit-*`
   与结构化 body（`code:'IDENTITY_RATE_LIMIT'`、`layer`、`retryAfterSeconds`、`message`），
   拒绝时不调用 `next`；可直接接入 `../../middleware/src/middleware.mjs` 的 `createChain`。
