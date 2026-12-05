# 跨站进入后会话丢失：Cookie 属性整改与核验报告

模块：`cookie`（新增 `src/jar.mjs`、`src/policy.mjs`、`src/storage-options.mjs`、`src/entry-sim.mjs`、`verify.mjs`、`test/session-policy.test.mjs`）。
既有 `src/cookie.mjs` 的 `serialize/parse/validatePrefix/remove` 与 12 条原自检原样保留；仿真直接复用 `session` 模块的 `createSessions` 和 `csrf` 模块的 `needsProtection/doubleSubmit/checkOrigin`，这三个模块的源码没有改动。

复跑：

```bash
node --test            # 全仓 517 例通过（基线 480 + 本模块新增 37；cookie 模块合计 49 例）
node cookie/verify.mjs # 15 条不变量全过，退出码 0，证据写入 artifacts/cookie-*.json
```

## 1. 事故链路与三层根因的复现

题面给的现象分三层，`entry-sim.mjs` 用固定时钟和保留测试域（`example.com`、`newsletter.test`、`example.net`）把同一串进入字符串跑成 8 个阶段的旅程（邮件落地 → 落地页接口 → 订单页 → 账户页 → 登录子域页面/接口 → 移动站首页 → 写订单），每层缺陷都有独立剖面复现。

进入串（纯字符串，解析器 `parseEntryString` 是纯函数）：

```
feedback-entry-v1|source=mail.newsletter.test|target=https%3A%2F%2Fwww.example.com%2Factivity%3Fid%3D42|campaign=spring-2026
```

注意来源域取 `mail.newsletter.test`，与业务域 `example.com` 的可注册域不同，这才是真正的跨站进入；若把邮件来源写成 `mail.example.com`，浏览器发出的 `Sec-Fetch-Site` 会是 `same-site`，Strict 也会携带，事故前提就不成立。

第一层，SameSite 最严模式。`strict` 剖面（`SameSite=Strict`，域和路径已正确）下，E1 跨站顶层 GET 落地时 `CookieJar.forRequest` 按规则不返回 sid，请求头为空；服务端 `resolveSession` 拿不到会话，页面中间件签发新会话并 `Set-Cookie: sid=<新id>; SameSite=Strict; Domain=example.com; Path=/; Max-Age=1800`。新 Cookie 与事故前那份 `sid=<seed>` 的键 `name|domain|path` 完全相同，`CookieJar.set` 覆盖旧记录：轨迹里 `E1.overwrote === seedSids.primary`，计数 `mints=1, overwrites=1`。与此同时 `runProfile('strict').u1SessionsAlive === 1`——服务端老会话没过期、没被删，只是浏览器再也不会把它发上来，与题面“服务端的会话还在、没过期”一致。

第二层，域划分。模式放宽到 Lax 后，`domainSplit` 剖面按题面拓扑预置两份同名 Cookie：主站侧 `sid=s1-…; Domain=example.com; Path=/`，登录服务侧 `sid=s2-…; Domain=login.example.com; Path=/`。请求 `login.example.com` 时两份都匹配域与路径，罐按“路径长 → 域更具体（标签数多）→ 写入顺序”排序，子域那份排在最前；服务端用仓库现有的 `parse`（重复键取先出现的）解析，拿到 `s2`。轨迹的 sid 序列是：

```
E1-E4、E8（www.example.com）-> s1-1700000000000
E5-E6（login.example.com）    -> s2-1700000000000
E7（m.example.com）           -> s1-1700000000000
```

同一个用户 `u1` 在不同主机页面拿到两个不同会话（`splitDistinctSids=2`，该剖面服务端有 2 条存活的 `u1` 会话）。两份会话各自滑动过期、各自受 `maxPerUser` 踢除影响，生命周期不再一致，表现为“放宽之后还剩零星掉线”。

第三层，路径。`pathBug` 剖面把会话 Cookie 的 Path 设成写会话那次响应的接口路径 `/api/auth/session`（深度 3）。15 条业务页面路由（`/`、`/activity`、`/orders`、`/account`、`/login`……）没有一条落在该前缀下，`pathMatches` 覆盖 `0/15`；E1/E3/E4/E7 的请求里 `sidParsed` 都是 `null`，每个文档阶段都被迫签发新 Cookie（`mints=5, overwrites=5`，同键互相覆盖）。只有 `/api/auth/session` 与其子路径（如 `/api/auth/session/refresh`）带得上。判断 Path 的依据是“哪些页面需要读到它”，这些页面路由的最长公共根是 `/`（`deriveBusinessRoot` 实算结果），不是产生 Cookie 的接口路径。

叠加剖面 `legacyAll`（Strict + 域分裂 + 接口路径）同时呈现三类症状：E1 落地匿名；E5 登录子域页面因为那份 `Path=/` 的子域 Cookie 仍在，解析到 `u1`——这正是“主站页面掉、登录服务页面正常”的割裂来源。

## 2. 整改设计：读放宽、写收紧，模式按进入方式定

交付剖面 `fixed` 的属性在 `deliveredCookieOptions()` 一处定义：

```
Set-Cookie: sid=<服务端会话id>; Path=/; Domain=example.com;
            SameSite=Lax; Secure; HttpOnly; Max-Age=1800
```

- 模式取 `Lax`（数值编码 1）。它对跨站顶层安全导航（邮件链接落地的 GET）携带 Cookie，对跨站 POST 与跨站子请求不携带，正好是式子“读请求放宽、写请求收紧”在浏览器层的落点。`modeForEntry` 保留按进入方式分流的策略：产品存在站外邮件入口（`exposure='cross-site-entry'`，本题）时会话 Cookie 固定 Lax，站内跳转在 Lax 下同样携带；纯站内系统（没有任何站外入口）才对所有进入方式用 Strict。不做全局一刀切——把所有 Cookie 设成 Strict 的反例就是 `strict` 剖面复现的结果：任何外部链接进来的人先被要求登录一次。
- 写操作的收紧放在服务端闸门 `authorizeWrite`：非安全方法必须通过 `csrf.doubleSubmit`（Cookie 里的 `csrf` 与请求头 `x-csrf-token` 常量时间比较）并且 `csrf.checkOrigin` 核对 `Origin` 主机与目标主机一致；回调类路径走 `exemptPaths` 改由签名验证（与 `csrf` 模块既有设计一致）。旅程 E8 的合法写（双提交令牌 + 同源 Origin + 有效 u1 会话）`writeAccepted=true`；直接探针里缺令牌返回 `csrf_missing`、跨来源返回 `origin_cross_origin`、GET 不触发闸门。跨站写在浏览器层已经拿不到 Lax 会话 Cookie，服务端闸门是第二道。
- 域统一到可注册顶级域 `example.com`（`apexDomainForHost` 对 `www/login/m/api/example.com` 与 `www.example.co.uk` 等 7 个夹具主机的推导全部与基准表一致）。一份 `Domain=example.com` 的 Cookie 覆盖 5 台业务主机，`fixed` 轨迹 8 个阶段只有 1 个 sid、`mints=0, overwrites=0`。题面给的另一条合法路线“按子域严格分开”也做了对照验证：host-only 的 `sid_www@www.example.com` 与 `sid_login@login.example.com` 互不匹配对方主机（`separateSubdomain.isolated=true`），代价是各子域登录态独立、需要额外 SSO 才能打通；本业务要求跨页面同一登录，所以选顶级域统一。
- 路径取业务根 `/`。

## 3. 三个结论与两成误差核对

误差口径固定为 `|actual - reference| / |reference| ≤ 0.2`，分母是题目结论对应的基准值（`withinTwoTenths` 显式传 reference，不用 `Math.max` 当分母，避免 100 与 125 这类边界把 25% 算成 20%）。所有数值由 `node cookie/verify.mjs` 当场计算并写入 `artifacts/cookie-conclusions.json`，不是手填。

| # | 结论项 | 取值（数值） | 独立核算 | 相对误差 |
|---|---|---|---|---:|
| 1 | 模式的取值 | `SameSite=Lax`（编码 1；Strict=0、None=2） | 6 上下文 × 3 模式，罐引擎判定与手写规格表 18 项全一致；Lax 需求违反数 0（Strict 1、None 2）；60 个确定性外部落地上下文的 Lax 携带率 1.0；Lax 跨站写泄漏率 0，None 为 1 | 0% |
| 2 | 域的划分 | 统一顶级域 `Domain=example.com`（域作用域个数 1；事故态 2 份同名域） | 7 主机可注册域推导 7/7 符合基准；顶级域 Cookie 覆盖业务主机 5/5；端到端固定剖面 distinct sid=1，分裂剖面=2 | 0% |
| 3 | 路径的设置位置 | `Path=/`（层级深度 0；事故值深度 3） | 15 条页面路由根路径覆盖 15/15，事故路径覆盖 0/15；`jar.pathMatches` 与独立的 `referencePathMatch` 在 14 组边界（含 `/api/` vs `/api`、`/api` vs `/api2`）零分歧；公共根推导为 `/` | 0% |

这些核对里 reference 与 actual 来自两条路径：规格表/路由基准表是题面要求的直接编码，actual 来自 Cookie 罐引擎和真实 `runProfile` 轨迹；路径对拍是两套独立写法。数值全部是确定性事故模型上的结果——仓库里没有线上流量数据，报告不把夹具统计写成“实测线上”；成本类数字（下节）是显式工程估算。

## 4. 重放一致性

题目要求“同一串跨站进入重放两次要给同样的登录状态”。`replaySameEntryTwice` 做了两层验证：

1. 两个全新世界（同一固定时钟起点、各自新建会话存储与 Cookie 罐）各跑同一进入串，瘦轨迹（每阶段的用户、sid、是否签发/覆盖、写闸门结果）的 SHA-256 都是 `639d828d62a392802897932d5459234d4b93f55ffa75523055dcfc9d0b7824fb`，`independent.equal=true`。
2. 同一个世界把整段旅程连续跑两遍，两次哈希相同；第一遍后计数 `mints=0, overwrites=0`，第二遍后仍为 0——固定配置下第二次进入不会签发新会话、不会顶掉旧 Cookie。

固定剖面的登录状态序列八个阶段全部是 `u1`：`E1-email-landing:u1 E2-landing-me-api:u1 E3-switch-orders:u1 E4-switch-account:u1 E5-login-subdomain-page:u1 E6-login-subdomain-api:u1 E7-mobile-home:u1 E8-write-create-order:u1`。

## 5. 另外两种存法的对照与选型

两种机制都给出了可运行实现：`createBrowserStorage` + `createStorageSessionClient`（按源隔离的存储与自动附头），`createTokenAuthority`（HMAC-SHA256 签名、`exp` 校验、刷新令牌、jti 吊销、常量时间比较；测试覆盖过期/篡改/吊销/刷新）。

在同一组 3 个页面源（www/login/m）× 3 个 API 主机（www/login/api）矩阵上跑真实机制：

| 存法 | 跨站可用性（携带且被接受） | 实现成本（显式条目估算） | 成本效用 `1-hours/32` | 加权分（u 权重 0.6，成本 0.4） |
|---|---:|---:|---:|---:|
| 签名令牌放请求头 `Authorization: Bearer` | 9/9 = 1.0000 | 32 人时（签发验签 4、过期声明 3、刷新 8、吊销 6、密钥轮换 5、CORS 3、客户端存储 3） | 0 | **0.6000（第一）** |
| 会话标识放浏览器存储 + 拦截器自动附 `X-Session-Id` | 3/9 = 0.3333（标识只种在登录源 `login.example.com`，其余源受同源隔离读不到） | 19 人时（存储封装 2、拦截器 2、过期同步 3、XSS 加固 4、预检边界 2、跨子域 SSO 回种 6） | 0.4063 | 0.3625 |

排序由 `rankStorageOptions` 从矩阵指标与成本模型算出，`chooseStorageOption` 返回的 `chosen` 等于排序第一（测试断言一致）。敏感性：可用性权重在 0.40–0.80 逐档扫描，赢家始终是签名令牌；生产权重 0.6 的 ±20% 邻域 [0.48, 0.72] 内 `bandStable=true`；对成本做最不利冲击（浏览器存储 19×0.8=15h、签名令牌 32×1.2=38h）后赢家仍是签名令牌（0.600 对 0.442）。

选型结论：**面向 API/SPA 与跨域客户端通道，选签名令牌放请求头**——它不受 Cookie 的 SameSite/Domain/Path 约束，矩阵里跨主机全通，代价是过期、刷新、吊销、密钥都要自己建（代码里已有最小实现与测试）；浏览器存储方案最省事，但存储按源隔离，在本题的 www/login 多子域拓扑里天然分裂，只适合单一源的纯同源后台。

必须划清的边界：这两种存法都无法把凭据附加到跨站顶层文档导航——浏览器导航不经过页面 JS 拦截器，也不允许脚本给导航请求加头。题面报告的故障点恰恰是邮件链接那次顶层页面加载，这个阶段只有 Cookie（Lax）能自动携带。所以本次事故的主修复是第 2 节的 Cookie 属性组合；签名令牌是并行的 API 通道选型，不替代 Cookie。这与题面“按进入方式分别设，不要全局一刀切”的取舍一致：导航读链路用 Lax Cookie，状态写操作靠服务端来源/令牌闸门，跨域 API 再用签名令牌。

## 6. 改动清单与验证

新增：

- `cookie/src/jar.mjs`：域/路径/SameSite 规则与 `CookieJar`。
- `cookie/src/policy.mjs`：进入分类、交付属性、写闸门、误差与哈希工具、业务夹具与进入串解析。
- `cookie/src/storage-options.mjs`：两种替代存法实现、成本模型、加权排序与敏感性。
- `cookie/src/entry-sim.mjs`：旅程仿真、五个配置剖面、三结论核算、`runVerification`。
- `cookie/verify.mjs`：一键核验入口，写 `artifacts/cookie-conclusions.json`、`cookie-replay.json`、`cookie-sim.json`。
- `cookie/test/session-policy.test.mjs`：37 条用例（规则边界、罐排序/覆盖、闸门、令牌生命周期、四个缺陷剖面、重放哈希、结论与不变量）。
- `cookie/REPORT.md`（本文件）。

修改：`cookie/README.md`（模块说明与复跑）、根 `package.json`（新增 `verify:cookie` 脚本）。未改动任何既有 `src`/`test` 文件。

验证记录：

```bash
$ node --test
# tests 517 / pass 517 / fail 0
$ node cookie/verify.mjs
[不变量] 15/15 通过
VERIFY OK（退出码 0）
```

15 条不变量覆盖：fixed 全阶段 u1 且零签发/零覆盖、两层重放哈希相等且同世界二次零签发、Strict 复现顶掉老 Cookie 且老服务端会话存活、域分裂 2 身份 vs 统一 1 身份、路径缺陷页面带不上、模式矩阵 18 判定一致、域推导 7/7、路径对拍零分歧、四项两成核对全过、写闸门四探针、令牌五机制、选型与排名一致且权重带稳定。

仿真的已知简化：SameSite 未建模 Chrome 对新建 Cookie 的“Lax + 2 分钟临时放行 POST”历史例外（本题链路不含该窗口依赖）；Cookie 头同名排序采用题面所述“更具体域优先”的确定性口径，与仓库 `parse` 先出现优先配套；未模拟真实浏览器的缓存、代理与多标签竞争。这些简化不影响三个结论与重放性质。
