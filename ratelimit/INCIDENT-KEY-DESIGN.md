# 限流键修复设计：从「按地址一个人」到「账号 + 地址两层」

对应复盘：一个季度 428 张标题相同的「请求过于频繁」工单（客服自建分类），
按来源地址聚合后 391 张落在同一地址——一栋写字楼的统一出口（NAT），
楼内几百人在系统眼里是同一个调用方。实现位于 `src/identity-ratelimit.mjs`，
自检位于 `test/identity-ratelimit.test.mjs`，数字回放见 `scripts/incident-report.mjs`
（`npm run ratelimit:incident`）。

## 1. 事故因果链

| 事实 | 后果 |
| --- | --- |
| 限流键取来源地址 | 一栋楼共用一个出口，几百人共享一个桶 |
| 额度按单人设计 | 整栋楼平摊单人额度，正常用户谁都不够用 |
| 客服分类是自建的、无人注意 | 428 张同质工单堆积，直到按地址聚合才暴露 |
| 客户端原样弹出服务端提示 | 用户只看到一句话，后端无法从提示区分原因 |

结论：**问题不在额度大小，在键选错了。** 调参（放宽/收紧）在错误的键上只会
「越调越像在惩罚正常用户」。

## 2. 键的选择：键要唯一标识调用方

`resolveCallerKey(ctx)` 的优先级：

1. **已登录**：用业务身份账号。识别 `accountId / userId / uid / account.id /
   account.uid / user.id / user.uid`（含上游认证中间件挂在 `ctx.account` 上的形态），
   键为 `account:<id>`。
2. **未登录**：才用来源地址，键为 `ip:<addr>`。地址解析顺序
   `req.ip` → `X-Forwarded-For` 首跳 → `X-Real-IP` → `socket.remoteAddress`，
   并剥离 `::ffff:` IPv4-mapped 前缀、归一化大小写。代理环境下不能只信 socket 地址。
3. 两者都没有：`anonymous` 共享桶（仍受地址层总闸约束）。

键带 `account:` / `ip:` 前缀，避免账号 id 与 IP 字符串撞键；共享缓存 store 时
`prefixWindowStore` 再按层加 `idrl:account:` / `idrl:address:` 前缀。

阶段效果（叙述中的数字，回放脚本以确定性模拟复现机制）：换成账号键当天，
那栋楼的用户不再报障，**428 → 9**；剩下 9 张是同一个人在刷接口。

## 3. 两层结构与阈值量级

| 层 | 键 | 窗口/默认额度 | 职责 |
| --- | --- | --- | --- |
| 账号层（细） | `account:<id>` | 1 秒窗口、默认 5 次（每秒几次） | 正常用户之间隔离；秒级拦住单账号刷接口（剩余 9 张的情形） |
| 地址层（粗） | `ip:<addr>` | 60 秒窗口、默认 60 次（每分钟几十次） | 匿名调用总闸；账号农场的聚合兜底；按办公室人数乘积放宽 |

两层默认 `limit` 数值比 60/5 = 12（约一个量级），窗口粒度比 60 倍——
细层是秒级突发闸，粗层是分钟级总量闸，阈值不能取成一样。

### 地址层额度的乘积口径

```
concurrentUsers = people × peakRatio          # 楼里实际人数 × 峰值并发比例
addressLimit    = perUserLimit × concurrentUsers
                = perUserLimit × people × peakRatio
```

`officeAddressLimit()` 实现该乘积，返回 `{ limit, raw, concurrentUsers, ... }`；
默认向上取整（峰值边界宁可多一个计数，不误罚正常用户），可注入 `rounding`。
示例：400 人、峰值比例 0.1 → 40 个并发；单用户分钟切片取 1 → 地址闸 40 次/分
（即「每分钟几十次」的出口总闸）；若沿用旧的单人额度 10 次/分作切片，
乘积为 400 次/分——宽度由实测人数与峰值比例定，而不是拍脑袋。

## 4. 判定顺序：先账号，后地址

`createIdentityRateLimiter.check()` 的固定顺序：

1. 解析调用方身份；
2. 已登录则先查**账号层**。账号层拒绝 → 立即返回 `{ allowed:false, layer:'account' }`，
   短路，不再消耗地址层计数；
3. 账号层通过（或匿名请求本就没有账号层）→ 查**地址层**。地址层拒绝 →
   `{ allowed:false, layer:'address' }`；
4. 两层都通过才放行，`layers` 数组记录每层结果，拒绝时 `layer` 即第一个失败的层。

为什么顺序有讲究：若先判地址且地址桶是旧的单人窄额度，登录用户会被同一出口下
楼内的匿名流量在粗键层连带拒绝——这正是 391 张工单的机制。账号优先把
「单用户滥用」的定性留在细键层；地址层只承担它该承担的聚合职责。

计数语义采用缓存模型：`createFixedWindowCounter` 每次命中 `count += 1`
（被拒命中也累加，与 Redis `INCR` 一致），窗口条目带 `resetAt = 首命中 + windowMs`，
写 store 时 TTL 取到窗口结束的剩余毫秒——**过期时间与额度窗口对齐**。
窗口越过 `resetAt` 后下一次命中开新窗。store 是可选注入的
`{ get, set(key, entry, ttlMs), delete }` 契约，生产可接 Redis
（真实实现可用 `INCR` + 首次 `EXPIRE` 原子化）；测试用注入时钟 + 内存 store。

## 5. 为什么两层缺一不可

- 只按地址（粗键）：安全、换账号无用，但一栋楼/一个 NAT 后的正常用户互相拖累，
  误伤率随共享人数线性恶化（权衡模型中 100 人、50 并发、窄桶 1/s 时误伤率 98%）。
- 只按账号（细键）：正常用户互不影响（误伤≈0），但攻击者注册 A 个账号，
  穿过能力放大为 `A × qAccount`；100 个号、每号 2/s 即可打满 200/s 目标（被绕率 100%）。
- 两层组合：账号层把单账号压在秒级额度；地址层把同一出口的总流量压在乘积闸口，
  农场的穿过上限为 `min(A × qAccount, qAddress)`。回放脚本中 60 个农场账号
  （每号 1 次、账号层 5/s 全过）被 40/分的地址闸收口为 40 放行 / 20 拒绝；
  关掉地址层则 60 个全放行。

## 6. 误伤率 vs 被绕概率：量化后按哪个更疼选

`evaluateKeyScheme(scheme, params)` 是纯算术规划模型（无随机、确定性）：

- `falseRejectRatio`：峰值正常需求中被桶容量挡下的比例
  （粗键按聚合需求 `C·u` 对 `Q_address`；细键按代表性用户速率 `u` 对 `Q_account`；
  两层取两个超限比例的并集 `1-(1-a)(1-b)`）。
- `bypassRatio`：攻击者目标速率中能穿过的比例
  （粗键容量 `Q_address`；细键农场容量 `A·Q_account`；两层 `min(A·Q_account, Q_address)`）。

`chooseKeyScheme(rows, { falseInjuryWeight, bypassWeight })` 以
`cost = wF·误伤率 + wB·被绕率` 取最小。回放中的三种偏好：

- 误伤更疼（wF=0.9）且只在两套单键间选 → `account-only`；
- 被绕更疼（wB=0.9）→ `address-only`；
- 等权且允许组合方案 → `two-layer`。

这正是复盘结尾「两套做法各算一次误伤率和被绕概率，照哪个更疼挑一条」的可执行化；
本次事故的答案是两层组合，而不是在单键方案里二选一。

## 7. 前端与接入

- 服务端拒绝响应为结构化 JSON：`{ error:'RATE_LIMITED', code:'IDENTITY_RATE_LIMIT',
  layer, scope, key, accountId, address, retryAfterMs, retryAfterSeconds, message }`，
  响应头带 `Retry-After`、`X-RateLimit-Limit/Remaining/Scope/Layer/Key`。
- `message` 由 `rateLimitUserMessage` 按层生成：账号层「操作过于频繁，请 N 秒后再试」、
  地址层「当前网络请求过于频繁，请 N 秒后再试」、兜底「请求过于频繁，请稍后再试」
  （即工单里那句原话）。旧客户端原样弹一句也仍然成立；新客户端可按 `layer`
  区分「稍等重试」与「换网络/登录」等不同引导。
- `identityRateLimitMiddleware(limiter)` 适配仓库 `middleware.createChain`：
  放行挂 `ctx.rateLimit` 并 `await next()`；拒绝写 429 且不调用 `next`，
  请求不触达业务/存储层。

## 8. 验证

- `node --test ratelimit/test/identity-ratelimit.test.mjs`：35 例，覆盖键解析、
  地址归一化与代理头、窗口计数与 TTL 对齐、默认阈值量级、账号隔离、匿名共享桶、
  农场收口与对照、事故回放、顺序短路、共享 store 前缀、乘积测算与非法参数、
  权衡模型手算值与权重翻转、文案与中间件链路。
- `npm run ratelimit:incident`：确定性回放 428/391/9 的机制数字与权衡表，
  末尾对关键不变量断言，失败时退出码 1。
- 全仓 `npm test`：原有 730 例 + 新增 35 例全部通过。
