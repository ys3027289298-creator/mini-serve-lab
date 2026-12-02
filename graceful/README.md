# graceful

发布期 502 的三层成因：进程收信号即退（掐断在途）、健康检查仍报健康（LB 继续转发）、
LB 摘除有延迟（在途队列）。本模块给出确定性的优雅停机状态机和发布重放模拟器。

`node --test` 跑自检（状态机 14 项 + 模拟器 8 项）。

## 结论一：排空顺序（四步，不能跳）

```
SIGTERM
  │
  ├─ 1. 健康检查置不健康（running -> unhealthy），请求仍接住
  ├─ 2. 等满摘除窗口 drainMs，期间 LB 探针发现 503、下一轮摘除
  ├─ 3. 停止接新连接（unhealthy -> draining），accept 一律拒绝
  └─ 4. 等在途请求跑完：归零干净退出；超 p99 强制退出并记日志
```

跳步的代价（模拟器可复现，见 `test/simulator.test.mjs`）：

| 策略 | 502 构成 | 本场景 502 数 |
| --- | --- | --- |
| naive（收信号即退） | 在途掐断 + 摘除延迟内转发失败 | 3 |
| noHealth（跳过第 1 步） | draining 与 LB 摘除之间的转发被拒 | 3 |
| graceful（完整四步） | 0 | **0** |

## 结论二：排空时长 = 健康检查周期 × 2

LB 在周期边界采样，最坏情况下信号刚错过一个探针点，要等近一个周期才被发现，
再一个周期摘除才生效。只等 1× 周期会漏掉一轮检查：模拟器中 `drainMs=99ms`
（周期 100ms、信号不对齐边界）产生 3 个 502；`drainMs=200ms` 为 0。

在途请求不能无限等：任一请求年龄超过 **p99 请求耗时**即强制退出并写
`graceful_shutdown_force_close`（reason=`p99_exceeded`）。取 99 分位而不是最大值，
因为等最后那千分之一的慢请求拖住整个发布不划算。

取舍：排空久 → 发布慢但零掐断；排空短 → 发布快但有 502。

## 结论三：长连接单独计数，按连接时长强制关

SSE/WebSocket 不会「跑完」，按请求数判零永远不成立。长连接不并入 `inflight`，
用独立计数（`acceptLong/endLong`，`longConnectionCount`）；连接年龄超过
`maxConnMs` 即强制关闭（reason=`conn_age_exceeded`，日志带 connId）。
排空完成条件是「普通在途 = 0 **且** 长连接 = 0」。

## 确定性重放

`src/simulator.mjs` 用 1ms 步进的固定时钟模拟 LB 探针 + 停机状态机，无随机数、无墙钟。
同一份配置重放任意次，`cut / lbRejected / forced / total502` 逐项相同——
测试「同一段发布流程重放两次要给同样的 502 次数」即对两次结果做 `deepEqual`。

## 用法

```js
import { createShutdown } from './src/graceful.mjs';

const shutdown = createShutdown({
  drainMs: healthCheckIntervalMs * 2,  // 摘除窗口
  p99Ms: metrics.p99RequestMs,         // 在途请求上限
  maxConnMs: 10_000,                   // 长连接上限
});

httpServer.on('request', (req, res) => {
  const a = shutdown.accept();
  if (!a.ok) { res.writeHead(503).end(); return; }
  handle(req, res).finally(() => shutdown.done());
});
// 健康检查端点：shutdown.healthy() 为 false 时返回 503
process.on('SIGTERM', () => shutdown.begin());
setInterval(() => shutdown.tick(), 50);
```
