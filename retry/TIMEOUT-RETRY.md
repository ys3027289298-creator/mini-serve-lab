# retry / timeout / idempotency 三个模块的改造：超时阈值、重试策略

`node --test` 跑自检（全仓 306 个测试，本次新增 45 个）；
`node retry/scripts/policy-report.mjs`（或 `npm run report:retry-timeout`）打印全部对照数字。

## 事故口径：失败率 0.3% 但用户侧 0%

监控上调用下游失败率 0.3%、用户侧失败率 0%，运维说「等于没问题」。这个说法不对：
用户侧为 0 只是因为失败都被重试救回来了，说明**下游一直在抖，重试把这些抖动盖住了**。
重试记录里失败集中在两类：

| 类型 | 占比 | 特征 |
|---|---:|---|
| 超时 | 70% | 耗时大量堆在 **3 秒左右**，而阈值正好 3 秒 |
| 连接被重置 | 30% | 抖动窗口内的连接层失败 |

「耗时堆在阈值附近」说明这些不是真的慢，是**卡在阈值边缘被误判**。把阈值放宽到 5 秒，
超时率从 0.3% 降到 0.05%；反过来，平均耗时涨了。这就是取舍：
**阈值紧则误判多，松则真慢的请求拖得久**。结论：不要用一个固定阈值卡所有调用。

## 三件事的解法

### 1. 超时阈值：每个接口由自己的 p99 × 安全系数定

实现见 `timeout/src/policy.mjs`：

```
timeoutMs(endpoint) = p99(endpoint 耗时) × safetyFactor
safetyFactor = 1.5   （给网络抖动留余量）
```

- `percentile` 用经验分布线性插值（R-7），`p99` 是它的 0.99 分位；
- 阈值向上取整到 `roundToMs`，**取整本身也不得把误差推过两成**，
  否则 `timeoutMsFor` 直接抛错（`THRESHOLD_MAX_TOLERANCE = 0.2`）；
- `planThresholds({ 接口名: 耗时样本 })` 逐接口算，相同输入必得相同输出；
- `compareFixedToAdaptive` 在同一批样本上对照固定阈值与每接口阈值。

报告实测（对数正态耗时，每接口 2 万样本，固定阈值 3000ms）：

| 接口 | p99 (ms) | 每接口阈值 (ms) | 固定超时率 | 自适应超时率 |
|---|---:|---:|---:|---:|
| order.query | 317.0 | 476 | 0.000% | 0.090% |
| cart.read | 1377.0 | 2066 | 0.005% | 0.115% |
| trade.report | 3383.1 | 5075 | **1.735%** | 0.050% |
| user.profile | 76.0 | 114 | 0.000% | 0.030% |

慢接口 `trade.report` 的 p99 就在 3 秒高处，固定阈值把它 1.7% 的请求误判成超时；
每接口阈值（p99×1.5）把这一项降到 0.05%。快接口的阈值被压到几百毫秒，
不会白等到 3 秒。

### 2. 3 秒 → 5 秒的取舍，以及「平均耗时涨四成」是哪种口径

同一批样本上，固定阈值 3000ms → 5000ms：

```
超时率：0.435% → 0.015%
按阈值截断后的平均耗时：455.1ms → 457.8ms（+0.6%）
理论上界：超时率 × (5000 − 3000) / 平均耗时 = 0.435% × 2000 / 455.1 ≈ 1.91%
```

**单次下游调用口径下，平均耗时的涨幅有严格上界，最多只有百分之几**——
只有原本被判超时的那一小部分请求会变长。故事里的「涨四成」不可能来自这个口径，
只能来自**端到端成功请求**的口径：每次被救回来的请求要额外付出
「一次超时 + 退避 + 一次完整重试」的耗时。按 0.3% 失败率、3s 超时、1.2s 退避、
基线均值 45ms 估算：

```
0.3% × (3000 + 1200 + 3000) / 45 ≈ 48%
```

正是四成的量级。两个口径下结论一致：**按接口定阈值，不搞全局固定阈值**。

### 3. 重试策略：指数退避 + 抖动，且只对幂等方法生效

实现见 `retry/src/retry.mjs` 与 `retry/src/policy.mjs`。

**为什么立即重试等于白试**：现在是「立即重试两次、间隔 0」。下游抖动时，
重试发起时刻停在 t≈0，每次都撞在同一波抖动里。报告用抖动窗口模型量化：

```
抖动窗口：调用开始时刻 < 1500ms 时失败
立即重试（base=0，5 次）：   recovered=false attempts=5 delays=[0,0,0,0]
指数退避+抖动（base=1200）：  recovered=true  attempts=2 delays=[1702]ms
```

**退避参数怎么定**：

```
退避基数 base = 下游恢复所需的典型时间（baseFromRecovery）
抖动范围      = 基数的上下各一半（jitterRatio = 0.5）
               → 第 i 次退避落在 [0.5, 1.5] × min(cap, base × 2^i)
```

- `baseMs = 1200`（下游恢复典型时间），`factor = 2`，`capMs = 4000`，`jitterRatio = 0.5`；
- 抖动随机源可注入：`backoff(..., { rand })`；要复现就传 `createSeededRandom(seed)`（mulberry32）。

**反例：写操作不能盲目重试**。下单接口超时但实际已经成功，重试会下两单：

```js
canRetry(err, { idempotent: false })                       // { ok: false, reason: 'unsafe_non_idempotent' }
canRetry(err, { idempotent: false, idempotencyKey: 'k' })  // { ok: true,  reason: 'idempotency_key' }
canRetry(err, { idempotent: true })                        // { ok: true,  reason: 'idempotent' }
```

非幂等方法必须靠幂等键兜底（复用 `idempotency/` 模块）。`retry()` 新增
`isMethodIdempotent` 钩子，返回 false 时第一次失败就抛，不发第二次请求。

**两种重试位置对照**：调用方内部重试能感知业务语义（写请求不重试），
网关统一重试配置集中但看不到语义（写请求也被重放）。`compareRetryPlacements`
各算一次重试成功率与重复请求数，按「成功率 → 重复请求数」排序：

| 位置 | 重试成功率 | 重复请求数 | 平均调用数 |
|---|---:|---:|---:|
| caller | 100.00% | 200 | 2.00 |
| gateway | 100.00% | 400 | 3.00 |

两者都救回了失败，但网关无差别重试让 25% 的写请求也被重放，重复请求翻倍，故选 caller。

### 4. 三个数，误差不超过两成，且重放要确定

三个结论由 `planRetryPolicy({ p99Ms, recoveryMs, budgetMs })` 一次定出：

| 参数 | 公式 | canonical 值（trade.report） |
|---|---|---:|
| 超时阈值 `timeoutMs` | p99 × 1.5 | 5075ms（p99 3383.1 × 1.5 = 5074.6，误差 0.007%） |
| 退避基数 `baseMs` | 下游恢复典型时间 | 1200ms（抖动 ±50%） |
| 重试次数上限 `maxAttempts` | min(预算可容纳次数, 3) | 3（预算 20s 可容纳 3 次） |

- `assertThreeNumbers(plan, reference)` 逐项检查三个数的误差 ≤ 两成（`POLICY_TOLERANCE = 0.2`），超限抛错；
- `worstCaseRetryBudget(plan)` = 每次全撞满超时 + 退避取抖动上界，canonical 值 20625ms。

**同一串下游抖动重放两次必须得到同样的重试次数**。实现上把这条做成结构性保证：
`simulateRetries` 的重试次数只由**失败序列**与 `maxAttempts` 决定，
抖动随机数只改写等待时长、不改写次数。`replayRetryTrace` 返回：

```json
{ "deterministic": true, "attemptsStableAcrossSeeds": true, "attempts": 4,
  "delays": [1321, 2276, 5410],
  "seeds": [ { "seed": 42, "attempts": 4 }, { "seed": 43, "attempts": 4 }, { "seed": 44, "attempts": 4 } ] }
```

同一 seed 重放两次 delays 逐位相同；换 seed 后 delays 变化而 attempts 恒为 4。

## 验收条件对照

| 要求 | 实现 | 测试 |
|---|---|---|
| 阈值按接口 p99×1.5，不用固定阈值 | `timeout/src/policy.mjs` `planThresholds` / `compareFixedToAdaptive` | `timeout/test/policy.test.mjs` |
| 超时率与平均耗时取舍被量化 | 报告第 2 节 + `meanObservedLatency` / `exceedRate` | 同上 |
| 指数退避 + 抖动，抖动覆盖基数上下各一半 | `backoff(..., { rand })`，`jitterRatio=0.5` | `retry/test/retry-policy.test.mjs`、原 `retry.test.mjs` |
| 非幂等不重试，靠幂等键兜底 | `canRetry` / `retry` 的 `isMethodIdempotent` | `retry/test/retry-policy.test.mjs` |
| 两种重试位置按成功率与重复请求数排序 | `compareRetryPlacements` | `retry/test/policy.test.mjs` |
| 三个数误差 ≤ 两成 | `assertThreeNumbers` | `retry/test/policy.test.mjs` |
| 同一串抖动重放两次重试次数一致 | `replayRetryTrace`（次数与随机源无关） | `retry/test/policy.test.mjs` |
| 原有模块行为不变 | `retry`/`timeout`/`idempotency` 原测试全绿 | 全仓 306 个测试通过 |

## 文件

```
timeout/src/policy.mjs        # 分位数、p99×1.5 阈值、固定 vs 自适应对照、截断平均耗时
timeout/test/policy.test.mjs  # 15 个
retry/src/retry.mjs           # 新增 rand 注入、isMethodIdempotent、canRetry、
                              # createSeededRandom、simulateRetries / simulateAgainstWave
retry/src/policy.mjs          # 三个数一次定完、两成约束、重放确定性、重试位置对照
retry/test/retry-policy.test.mjs  # 17 个
retry/test/policy.test.mjs        # 13 个
retry/scripts/policy-report.mjs   # 全部对照数字（固定种子，可复现）
```
