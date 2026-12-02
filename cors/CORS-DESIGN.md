# CORS 跨域事故修复与三结论核验报告

- 任务：`reczz28gbiKwiZP3` · 仓库 `ys3027289298-creator/mini-serve-lab` @ `6209fb8`（`expand to 24`）
- 模块：`cors/`（来源匹配、预检、凭据、通配符）
- 环境：Node v18.19.1 / Ubuntu 24.04 (WSL2, kernel 6.18.33.2-microsoft-standard-WSL2)
- 自检：`node --test` **271 通过 / 0 失败**（基线 261 + 本次新增 10 条 CORS 策略测试；原 `cors/test/cors.test.mjs` 16 条原样通过）
- 定量核验：`npm run verify:cors` → **VERIFY OK，退出码 0**，原始数据 `cors/verification-results.json`
- 机器可读结论：`artifacts/conclusions.json`；模块内同名导出 `CORS_CONCLUSIONS` / `CONCLUSIONS`

---

## 1. 事故复述与排查路径

前端反馈接口跨域，而同一个接口用工具（curl/Postman）直接调用完全正常。这个差异本身就是线索：工具不带浏览器的 CORS 策略，也不发 `Origin` 时不受约束；浏览器会强制校验响应里的跨域头。

按响应头逐层看，得到三个独立问题，恰好对应题目要求的三个结论：

1. **带凭据请求缺一个合法的 Allow-Origin。** 跨域需要的头都在，但在「带凭据」（`credentials: include`，请求带 Cookie/Authorization）的请求里，`Access-Control-Allow-Origin` 被写成了通配符 `*`（或缺失具体回显）。Fetch 规范明确：凭据模式下 `ACAO: *` 非法，浏览器直接拒绝整个响应——所以工具能通、浏览器报错。修复方式是回显具体来源，且该来源必须在白名单内。
2. **预检缓存时间过长。** 预检（`OPTIONS`）结果带 `Access-Control-Max-Age`，浏览器据此缓存。后来允许的方法从旧集合改成新集合，老客户端仍命中缓存的旧预检，继续用旧方法发请求，表现为「改了配置还有一段时间不生效」。缓存时长必须短于 CORS 配置的变更频率。
3. **网关和应用各加了一份跨域头。** 网关上也有一段 CORS 配置，和应用中间件叠加，响应里出现两个 `access-control-allow-origin` 值。浏览器对重复头处理不一致：有的取第一个值、有的直接判错。跨域头只能在一处生成。

## 2. 结论一：允许来源的匹配规则 —— 白名单精确回显（规则码 1）

**规则写成式子：**

```
Access-Control-Allow-Origin = 请求头 Origin 的具体值
且 matchOrigin(Origin, allowedOrigins) === true
```

- 白名单条目支持两种形态：精确来源（`https://a.com`，含协议与端口，协议不同即不匹配）与一级子域通配 `*.a.com`。现有 `matchOrigin` 的语义被完整保留并由基线测试钉住：`https://x.a.com` 命中；裸域 `https://a.com` 不被 `*.a.com` 命中；多级 `https://x.y.a.com` 不命中；后缀伪造 `https://a.com.evil.com` 不命中；`null`/空来源不匹配。
- 命中后**回显请求的原始 `Origin`**，而不是输出 `*`；同时输出 `Vary: Origin`，避免缓存/中间层把 A 来源的响应错发给 B 来源。
- 带凭据时 `Access-Control-Allow-Credentials: true` 与具体 ACAO 共存是合法的；`*` + 凭据是非法配置，`validateConfig` 返回 `wildcard_with_credentials`，中间件构造时 fail-fast 抛错，纯头构建函数 fail-closed 返回空映射（不发出任何 CORS 头）。
- 安全取舍：白名单越宽越方便但风险越大。反例是「允许所有来源 + 带凭据」——等价于把带用户凭据的接口开放给任意站点（任何网页都能带着受害者 Cookie 调我们的接口），这是必须杜绝的组合。窄白名单安全，但新增来源要维护列表；本实验室的来源数量与变更频率都可控，选择窄白名单 + 一级子域通配。

**核验证据（`cors/verify.mjs` 批次 B01–B14）：** 14 条正反例全部符合期望——放行 8、拒绝 6、8 个命中用例的 ACAO 全部等于请求来源、**误放 0**。真实 HTTP 服务上：凭据预检 `Origin: https://a.com` → `ACAO: https://a.com` + `ACAC: true`；一级子域 `https://shop.a.com` → 回显 `https://shop.a.com`；多级子域与外域 → 无任何 ACAO 头行。

## 3. 结论二：预检缓存时长 —— 300 秒，由变更间隔推导

**不是拍一个常数，而是给出来源公式：**

```
CORS_CONFIG_CHANGE_INTERVAL_SECONDS = 3600   # CORS 配置（来源/方法）两次变更的最小间隔，按发布节奏的保守上界
PREFLIGHT_CACHE_SAFETY_RATIO        = 12     # 缓存 TTL 相对变更间隔的安全系数
PREFLIGHT_MAX_AGE_SECONDS           = min(600, floor(3600 / 12)) = 300
```

约束是 `maxAge < 变更间隔`：300 ≪ 3600，配置变更后旧预检缓存的滞后上界就是 5 分钟（最坏情况下一个在变更前一瞬间发出的预检，其缓存活到 `预检时刻 + 300s`）。旧代码里的硬编码默认 `maxAge = 600` 正是故事里「设得太长」的基线，本次保留为上限常量 `PREFLIGHT_MAX_AGE_CAP_SECONDS = 600` 但不再作为策略值。

**滞后窗口模拟（确定性，固定种子；模拟不进入响应头路径）：** 以 30 天为 horizon、变更间隔围绕 3600s 按 `[0.5x, 1.5x]` 抖动（每 30 天约 705–714 次变更），聚合预检流每 10s 一次，对 600 / 300 / 60 三档 TTL、种子 42 / 7 / 20261203 分别统计配置变更后旧预检缓存的最坏滞后：

| Max-Age | 三种子最坏陈旧滞后 | 平均滞后（种子 42/7/20261203） | 相对名义值最大偏差 | 跨种子波动 |
|---:|---:|---:|---:|---:|
| 600s（旧基线） | 600s | 595.1 / 595.2 / 595.1s | 0 | 0% |
| **300s（采纳）** | **300s** | 295.1 / 295.2 / 295.1s | 0 | 0% |
| 60s（更激进对照） | 60s | 55.1 / 55.2 / 55.1s | 0 | 0% |

所有实测值相对名义 TTL 的偏差都在题目要求的 ±20% 容差带内（脚本逐档断言），跨种子波动为 0（最坏值在一位小数精度上等于名义 TTL）。采纳 300s 把「改方法后老客户端沿用旧预检」的最坏窗口从 10 分钟压到 5 分钟，同时 5 分钟的缓存仍能吸收绝大多数预检请求，不会把 OPTIONS 打到每请求一次。团队若实测配置变更更频繁，应同步调小 `CORS_CONFIG_CHANGE_INTERVAL_SECONDS`，`derivePreflightMaxAge()` 会自动给出新值（且 `safetyRatio < 2` 会直接抛错，保证「短于变更间隔」不被破坏）。

## 4. 结论三：头部生成位置 —— 应用内唯一生成（位置码 1）

对两种路线各算一次**配置散落度**（CORS 策略/头部出现在几个配置点）与**排错难度**（0–5，是否跨进程跨层、应用自检能否覆盖、重复头的浏览器不确定性），按 `(散落度升序, 排错难度升序)` 排序：

| 路线 | 位置码 | 配置散落度 | 排错难度 | 能看到业务 | 结论 |
|---|---:|---:|---:|---|---|
| **应用内 CORS 中间件统一生成** | 1 | **1** | **2** | 是（路由/方法/凭据/请求头都在手里，有单测与 verify） | **选中** |
| 网关统一生成 | 2 | 1 | 4 | 否（策略在另一层，应用测试看不到；应用若残留 CORS 头就会叠加） | 备选 |
| 网关 + 应用双写（事故态） | 3 | 2 | 5 | 是但跨层 | 排除（根因） |

两条候选的散落度同为 1，平手时排错难度决定取舍：应用侧的 CORS 头是纯函数、可 `node --test` 钉死、可在 `verify.mjs` 里重放；网关侧的头要靠抓包/浏览器 DevTools 才能验证，且本次事故恰恰是「网关自己也加了一份、和应用叠加」——网关集中但容易被应用覆盖/叠加。题目点出的「前者能看到业务、后者集中但容易被应用覆盖」与打分结果一致；而且事故中第一个修复（回显来源）就发生在应用代码里，模块仓库 `mini-serve-lab` 的 `cors/` 也是可测试的交付面。

落地方式：

- `cors/src/cors.mjs#createCorsMiddleware(policy, appHandler)` 是唯一的 CORS 头生产者，接到真实 `node:http`：OPTIONS 由 CORS 层应答 204（带 `Allow-Methods/Allow-Headers/Max-Age`），实际请求补 CORS 头后交给业务 handler。
- `cors/gateway/nginx-cors.example.conf` 给出选定架构的网关配置：`proxy_pass` 透传上游响应头，**显式不写任何 `add_header Access-Control-*`**，并附上事故态反例与「若改走网关统一」的迁移条件（必须先删掉应用侧输出）。
- 重复头检测做成通用逻辑 `collectCorsHeaderLines(layers)`：按字段汇总各层产出，同一字段出现 >1 次即报重复。核验中，单生产者层组合 `duplicates = []`；双写层组合检出 `access-control-allow-origin` 出现 2 次（来自 `gateway-cors` 与 `app-cors-middleware`，值都是 `https://a.com`）以及 `access-control-allow-credentials` 2 次。另起一个真实的双写 HTTP 服务用 `rawHeaders` 计数，线上确实出现 **2 个 ACAO 原始头行**；而选定的单生产者服务上，所有命中请求的 ACAO 原始头行恰为 **1**，拒绝请求为 **0**。

## 5. 重放两次响应头一致（硬验收）

题目要求「同一批请求重放两次要给同样的响应头」。保证方式是把头部构建做成**纯函数**：`preflightHeaders / actualResponseHeaders / respondToRequest / replayBatch` 不读取时钟、不使用随机数、不做 IO，键的插入顺序固定，输入只有请求描述符与策略。

三层验证全部通过：

1. **纯函数层**：`cors/verify.mjs` 的 14 例批次连续跑 3 轮，`JSON.stringify` 完全相等（`replayIdentical = true`）。
2. **真实 HTTP 层**：起 `node:http` + `createCorsMiddleware` 服务，5 个请求（凭据预检/凭据 GET/一级子域预检/多级拒绝/外域拒绝）各用 `http.request` 重放 2 轮，对 `access-control-*` 与 `vary` 头做归一快照，两轮快照 `deepEqual`（`httpReplayIdentical = true`）。
3. **测试层**：`cors/test/cors-policy.test.mjs` 中 `replayBatch` 两轮 `assert.deepEqual`，以及真实 HTTP 两轮快照 `assert.deepEqual`。

## 6. 改动清单与复现

新增/修改（均在工作区，未改动基线 16 条 CORS 测试的断言）：

| 文件 | 说明 |
|---|---|
| `cors/src/cors.mjs` | 保留原有 `matchOrigin/headers/needsPreflight/validateConfig`；新增三结论常量、`withinTolerance/derivePreflightMaxAge`、`preflightHeaders/actualResponseHeaders/respondToRequest/replayBatch`、重复头检测与层组合、`createCorsMiddleware`、`CORS_CONCLUSIONS`/`CONCLUSIONS` 导出 |
| `cors/test/cors-policy.test.mjs` | 新增 10 条测试：常量与容差、打分选型、回显/子域/拒绝、fail-closed、纯函数重放、重复头检测、真实 HTTP 两轮重放 |
| `cors/verify.mjs` | 三结论定量核验 + 确定性滞后模拟 + 真实 HTTP 重放与双写对照，写出 `cors/verification-results.json`，失败退出码 1 |
| `cors/verification-results.json` | 本次运行的完整证据（含每案头快照、模拟明细、HTTP 两轮记录） |
| `cors/gateway/nginx-cors.example.conf` | 应用唯一生成架构的网关透传样例 + 双写反例 |
| `cors/README.md` | 用法、三结论表、核验命令 |
| `package.json` | 新增 `verify:cors` 脚本（`test` 仍为 `node --test`） |
| `artifacts/conclusions.json` | 三结论机器可读汇总（数值/证据/复现命令） |
| `artifacts/cors-report.md` | 本报告 |

复现：

```bash
npm test                 # 271 tests / 271 pass / 0 fail
npm run verify:cors      # VERIFY OK，退出码 0，刷新 cors/verification-results.json
node --test cors/test/   # 仅 CORS：26 tests / 26 pass
```

## 7. 小结

三个结论收敛为一组可执行、可测试、可复现的策略：**来源**走「白名单命中即回显具体 Origin、带凭据绝不通配」的精确规则（码 1）；**预检缓存**取配置变更间隔 3600s 的 1/12 = **300s**，严格短于变更频率并由公式推导、±20% 容差带内有模拟佐证；**头部生成位置**按散落度与排错难度排序选定**应用内唯一生成**（码 1），网关透传不写 CORS 头，双写重复头在纯模型与真实 HTTP 上均被复现并排除。同一批请求在纯管线与真实 HTTP 上重放两次，响应头逐键一致。
