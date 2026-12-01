# ratelimit

`node --test` 跑自检（全仓 210 个测试，本模块 quota 相关 24 个）；
`node ratelimit/scripts/quota-report.mjs` 打印分配数字与约束核验。

## 事故口径

压测 QPS 打到 2000 时限流没触发、错误率却上去了。排查结论：限流阈值配在
**单实例**上——每实例 2000，8 个实例合计 16000，而压测工具只打 2000，
任何单实例都碰不到自己的阈值。正确口径是**全局上限 G 只配一次**，
再按当前实例数 n 分配：单实例额度 `q_i ≈ G / n`，执行仍在实例本地完成。

- `src/ratelimit.mjs`：本地原语（令牌桶、滑动窗口），保持不变。
- `src/quota.mjs`：全局额度的确定化分配、周期微调、扩缩容与本地守卫（本方案）。
- `test/quota.test.mjs`：24 个测试覆盖故事数字、两成误差扫掠、确定性、
  慢节点再分配、扩缩容重放、周期门控与协调者宕机兜底。

## 三件事的解法

### 1. 全局阈值怎么分

**启动均分（无协调者也能开工）**：实例从服务发现拿到完整 id 列表，各自调用
`splitGlobal(G, ids)` 或 `startupQuota({ globalLimit, instanceIds, selfId })`
算出同一份额度。这是 `G / n` 的整数化，不是把 G 配成「每实例 G」。

**运行期按用量微调**：启动后实例每个周期上报实际用量，协调者用
`reconcileQuotas` 在均分骨架上把余量向忙实例倾斜，同时给慢节点保留地板：

```
floorEach = floor(β · G / n)              # β=0.5：每个实例的保底额度
residual  = G − n · floorEach             # 可微调余量（含取整零头）
demand_i  = used_i + rejected_i          # 上报用量；被拒量也是需求信号
q_i       = floorEach + apportion(residual, demand_i).q_i
```

- 选 **β = 0.5**：慢节点（机器负载高、处理少、额度用不完）仍保有约一半均分，
  不会被清零误限；它用不掉的那部分余量按需求加权流向忙实例，消除均分浪费。
  β=0 会让零上报实例拿到 0（饿死），β=1 退化为纯均分（慢节点浪费依旧）。
- 上报值在协调者侧再做 EMA 平滑（`ema`，默认 α=0.5），压住单周期抖动。
- 无论怎么调，`Σ q_i === G` 是构造不变量（见下）。

### 2. 零头怎么处理（误差 ≤ 两成，重算结果一致）

`G / n` 常有小数：`16000 / 7 = 2285.714…`。三种朴素做法都有问题，报告脚本
实测对照：

| 做法 | 结果（G=16000, n=7） | 问题 |
|---|---|---|
| 全员向上取整 | 7 × 2286 = **16002** | 合计超全局 2，限流口径被突破 |
| 全员向下取整 | 7 × 2285 = **15995** | 总量缺口 5，全局容量没用满 |
| 向上取整后把超出的 2 扣在编号最小实例 | inst-0 = **2284** | 比 floor 档 2285 还紧，该实例固定吃亏、容易被误限 |

本方案用**最大余数法（Hamilton）**：每人先拿 `floor(G/n)=2285`，余下
`r = G − n·floor = 5` 个零头，把 +1 发给小数部分最大的 5 个实例；
小数完全并列（均分场景）时按 **id 字典序**确定性决胜。结果
`5 × 2286 + 2 × 2285 = 16000`，且**任何人不低于 floor(G/n)**——
编号最小的实例最多拿到 +1，永远不会被扣到地板以下。

误差界（对均分情形）：floor 档实例相对理想份额的误差为 `r/G`，
ceil 档为 `(n−r)/G`，故最大单实例相对误差 `≤ n/G`。

- 故事规模 `16000/7`：最大误差 **0.0313%**（实测），远小于 20%。
- 测试对 G∈{5…50000}、n=1…64 中所有 `G ≥ 5n` 的 293 组组合扫掠：
  最大误差 **15.0%**（出现在 G=100, n=17 的极端小额度档），全部 ≤ 20%。
  若单实例份额本身小于 5（整数 QPS 粒度太粗），应把额度单位换成更细的
  计数窗口（如「每 100ms 令牌数」），分摊算法不变。

**确定性**：`apportion` / `splitGlobal` / `reconcileQuotas` 是纯函数，
不使用 `Math.random` 与墙钟；决胜只依赖 id 字典序，与成员数组顺序无关；
同一份用量快照重算任意次额度完全相同（测试含 100 次重算指纹与
「同输入两次 deepEqual」）。协调者的时间只走注入的 `now`，
固定「注册→上报→重算→摘实例→加实例」脚本重放两次，四轮计划序列逐字节一致。

### 3. 扩缩容时怎么调整

- **成员集是每轮计算的显式输入**：`reconcileQuotas({ globalLimit, members })`
  对当前 n 整体重算，不依赖历史编号。缩容时离开实例的份额自动进入余量池重分；
  扩容时新实例在首次上报前按中性权重参与余量分配，拿到接近均分的启动额度。
- **事件驱动 + 周期微调结合**：`register` / `unregister` 记入 churn 窗口，
  成员变化后立即 `reconcile({ force: true })`（扩缩容是低频大事，不等周期）；
  纯用量波动按周期门控 `reconcile()`，周期内重算返回同一计划对象。
- **周期由 churn 频率决定**（`tunePeriodForChurn`）：

```
period = clamp(round(maxMs / (1 + changesPerMin · sensitivity)), minMs, maxMs)
```

  默认 min 5s / max 60s。实测曲线：churn=0 → 60000ms；1/min → 30000；
  4/min → 12000；8/min → 6667；≥16/min 触下限 5000。变化快则周期短、
  跟得快；但周期短会放大上报噪声导致额度抖动——用三道闸对冲：
  周期下限（clamp）、用量 EMA 平滑、分摊本身的取整惯性（每轮每人至多差 1）。
- **协调者不是单点故障面**：它只是控制面规划者，**不在请求路径上**。
  每个实例用 `createQuotaGuard` 持有最近一次额度，内部就是复用
  `tokenBucket({ capacity: q_i, refillPerSec: q_i })` 的本地令牌桶，
  `take()` 无任何协调往返。协调者挂掉时实例继续按最后额度执行
  （启动阶段则用 `startupQuota` 从发现列表本地算均分）——既不会「全放行」
  （等于没限流），也不会「全拒绝」（等于全站故障）；恢复后上报补齐，
  下一轮微调自动收敛。规划函数是纯函数，协调者多副本用同一快照必然算出
  同一计划，可做主备与对账。

**为什么不选「共享令牌池 + 本地租借」**：那条路线把全局令牌放在中心池，
实例每次向池租借一批令牌、用完续租，零头与突发分配更精确，但每个租借周期
都要一次跨实例协调，租约到期还有续约/回收问题，延迟与协调压力随实例数
线性增长，且中心池本身回到单点。本方案把协调限制在**周期级**（上报与
微调分钟/秒级一次），请求路径只有本地令牌桶；零头用最大余数法在分配层
一次性消掉（误差 ≪ 20%），慢节点浪费靠用量加权微调解决，用少量额度
滞后换零 per-request 协调与确定性。

## API 速览

```js
import {
  splitGlobal,          // splitGlobal(G, ids) -> { quotas: {id:q}, rows, remainder }，Σq=G
  startupQuota,          // startupQuota({ globalLimit, instanceIds, selfId }) -> 本实例启动额度
  apportion,             // apportion(total, [{id, weight}]) 通用最大余数法加权分摊
  reconcileQuotas,       // reconcileQuotas({ globalLimit, members, reports, floorRatio=0.5 }) -> 微调计划
  ema,                   // ema(previous, sample, alpha=0.5)
  tunePeriodForChurn,    // tunePeriodForChurn({ changesPerMin, minMs, maxMs }) -> 周期 ms
  createQuotaCoordinator,// 状态机：register/unregister/report/reconcile/plan/cycle
  createQuotaGuard,      // 本地守卫：quota / setQuota(q) / take(n) / peek()
  createStartupGuard,    // 启动引导：本地算额度 + 装好守卫
} from './src/quota.mjs';
```

典型接线：部署配置里只写 `globalLimit` 与服务发现的 `instanceIds`；
实例启动 `createStartupGuard` 获得本地限流；后台每周期
`coord.report(selfId, used, rejected)` 并 `coord.reconcile()`，
把 `plan.quotas[selfId]` 交给 `guard.setQuota()`；
监听到成员变更时对协调者 `register/unregister` 后 `reconcile({ force: true })`。
