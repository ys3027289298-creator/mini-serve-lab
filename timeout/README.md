# timeout

超时治理场景模块：把「请求超时但下游监控很快」的问题拆成总预算、连接池、DNS、环境配置和实现位置五件事，并用固定请求段做确定性重放。

```bash
node --test timeout/test/            # 只跑本模块
npm test                             # 跑全仓库自检（当前 290 个用例）
npm run timeout:report               # 生成并断言整定/重放报告
node timeout/bench/governance-report.mjs
```

## 三个整定结论

| 参数 | 交付值 | 计算口径 | 为什么是这个值 |
| --- | ---: | --- | --- |
| 超时阈值 | **1600 ms** | 下游 p99 `800ms × 安全系数 2` | `2 × p99` 给右尾一倍余量；扩池和 DNS 刷新后，固定回放里最大总耗时为 1589ms（含新连接 250ms 与 1339ms 长尾下游），不会误杀。它低于旧的全局 `3000ms`，远高于误推预发的 `300ms`。容差带 `1280–1920ms`。 |
| 连接池大小 | **64** | `ceil(峰值并发 48 / 复用率 0.75)` | 严格按题面公式；旧池 `8` 在 48 个同刻突发下产生排队超时，扩到 `64` 后突发不再排队。容差带 `51–77`。 |
| DNS 刷新周期 | **45000 ms（45s）** | `floor(DNS TTL 60s × 0.75)` | 刷新周期严格短于 TTL；启动先预解析，之后每 45s 后台刷新，缓存不会在 60s 过期点让 48 个连接同时解析。容差带 `36–54s`。 |

这些常量集中在 `src/governance.mjs` 的 `CANONICAL_SCENARIO` / `CONCLUSIONS`。接入真实数据时，用 `recommendTimeoutMs({ samples })`、`derivePoolSize({ peakConcurrency, reuseRate })`、`deriveDnsRefreshMs({ ttlMs })` 替换回放口径即可，公式和确定性不变。

## 故障链与回放结果

下游监控只记录下游服务自身响应时间，不包含客户端的 DNS、TCP/TLS 建连和连接池排队，所以「下游 p99=800ms」与客户端 3s 超时对不上并不矛盾。

`createScenarioTrace()` 生成 166 个固定请求：40 个早期低频请求、两组各 48 个同刻突发（20s 的连接池突发、70s 落在 60s DNS TTL 过期之后的解析尖峰）、30 个后期低频请求。`replayRequests()` 用注入式虚拟时间和连接可用时间做调度，不访问真实网络、不调用 `Date.now()` 或 `Math.random()`。

| 方案 | 超时次数 | 主要归因 |
| --- | ---: | --- |
| 旧配置：3s 全局超时、池 8、无后台 DNS 刷新 | **55** | queue 39、dns 16 |
| 只扩池到 64，仍无 DNS 后台刷新 | **6** | dns 6（均为 TTL 过期同刻尖峰） |
| 扩池 + 预解析 + 45s 后台刷新，超时仍 3s | **0** | — |
| 完整整定：1600ms（p99×2）、池 64、DNS 45s 刷新 | **0** | — |

同一段旧配置请求重放两次，超时次数都是 **55**，超时 ID 集合逐字节一致；该断言在 `test/governance.test.mjs` 和报告脚本中都有检查。

## 配置按环境隔离

`publishTimeoutConfig({ config, targetEnv })` 有两道发布闸门：

1. `config.environment` 必须等于 `targetEnv`。生产配置（`environment: 'production'`）发布到 `staging` 会抛 `EnvironmentConfigError`，阻止题面中的误推。
2. 每个下游的超时不能低于其 p99。预发被改成 `300ms`、而 orders 的 p99 是 `800ms` 时，即使环境名正确也会被拒绝。

超时必须按下游分别计算：快下游和慢下游共用一个全局值，会让快下游被慢下游的阈值拖累，或让慢下游被误杀。`recommendTimeoutMs()` 是纯函数，可对每个 downstream 保存一份 `p99 + safetyFactor` 策略；`buildTimeoutPolicy(DOWNSTREAM_POLICY_PROFILES)` 会一次生成 `orders=1600ms`、`inventory=500ms`、`payments=2400ms` 的独立阈值。

## 应用代码 vs 服务网格

`chooseTimeoutPlacement()` 对两种实现各算 `configCost`（1–5，越低越省）和 `effectiveScope`（1–5，越高越有效），再按权重合成分数：

- 应用代码：成本 4、范围 5、能按下游 p99 整定并归因 DNS/建连/排队/下游阶段；默认权重下 score=0.360。
- 服务网格：成本 2、范围 3、统一生效但看不到业务阶段语义；默认权重下 score=0.400。

本场景选择 **应用代码控制**，配置中心只负责按环境下发阈值；服务网格可作为外层粗粒度 deadline 兜底，但不应替代按下游的业务预算。若把权重改为明显偏向配置成本（`configCost: 0.8, scope: 0.2`），函数会选出服务网格，测试覆盖了这个排序反转。

## 文件

| 文件 | 职责 |
| --- | --- |
| `src/timeout.mjs` | 原有分级预算、剩余时间、超时归因、重试次数（保持不变） |
| `src/governance.mjs` | 三个数值公式、环境发布校验、实现位置打分、固定 trace、确定性回放与报告数据 |
| `src/dns-cache.mjs` | 可注入时钟的 DNS 缓存、启动预解析、按 TTL 推导周期的后台刷新与失败保留旧记录 |
| `test/timeout.test.mjs` | 原有 12 个预算/归因/重试用例 |
| `test/governance.test.mjs` | 24 个整定、校验、调度、重放和报告脚本用例 |
| `test/dns-cache.test.mjs` | 5 个预解析、后台刷新、TTL 过期和刷新失败用例 |
| `bench/governance-report.mjs` | 可执行报告；关键断言失败时退出码为 1 |
