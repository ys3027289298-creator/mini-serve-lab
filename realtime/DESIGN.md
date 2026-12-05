# realtime —— 实时看板可靠推送：心跳 / 断点补推 / 共享存储 / 传输选型

对应故障：实时看板一天十几次「不更新，刷新一下就好」。排查链路分三层，本模块把每层的
对策都写成了可执行、可自检的纯逻辑（`src/realtime.mjs`），`test/realtime.test.mjs`
里 40 个用例锁定行为与数值口径。

## 三个结论（口径与题设锚点一致，误差在两成内）

| # | 结论 | 取值 | 式子与来源 |
|---|------|------|-----------|
| 1 | **心跳间隔** | **30 000 ms（30 s）** | `h = floor(min(T_idle) × 0.5)`；链路最严代理空闲超时 `T_min = 60 s`，故 `h = 60/2 = 30 s`。规则是「心跳间隔小于空闲超时的一半」，30 s 意味着一次心跳丢失/迟到一个周期仍有约 30 s 余量 |
| 2 | **补推条数上限** | **100 条** | 补推量估计 `N = 断线时长 D / 平均事件间隔 Ī`（规划取 `D=60 s`、`Ī=5 s` → 典型 `N≈12`）；上限由可接受补推延迟反推 `C = floor(预算延迟 B / 单条耗时 c) = floor(2000 ms / 20 ms) = 100`。实际缺失 `M > C`（或游标不在保留窗口）→ 指示客户端**全量刷新**，不截断补推 |
| 3 | **事件存储的位置** | **所有副本共享的追加式事件日志**（Redis Streams / Kafka / Postgres 事件表，接口见 `createSharedEventLog`） | 多副本下重连被 LB 分到另一副本时，副本进程内存里没有该用户历史，补推无从补起。共享存储让任意副本都能从同一日志 `readAfter(lastId)` |

三个值在 `src/realtime.mjs` 的 `CONCLUSIONS` 单一出处导出，测试
「验收口径：三个结论落在题设锚点的两成容差内」锁定。

### 关键取舍

- **心跳疏密**：密 → 连接更活跃、抗代理超时更强，但心跳帧数与耗电线性上涨
  （`heartbeatFramesPerSec`：30 s 间隔下每客户端 0.033 帧/s；10 s 间隔涨到 0.1 帧/s）。
  间隔按**所有代理超时的最小值**定，不能按最长的那个——否则最严的一跳照样掐线。
- **共享存储 vs 按用户 id 粘性路由**：粘性路由（`stickyReplica`）简单、零额外读写，
  但粘性副本故障/重启时连接漂移到别的副本，本地内存历史丢失（测试
  「反例复现：粘性路由 + 副本本地内存」复现了 `cursor-missing` → 全量刷新）；
  共享存储多一次写、多一次读，但副本故障与漂移都不影响补推。推荐共享日志为底座，
  粘性路由可作为降低跨副本读取的优化/热缓存。
- **只做客户端重连、不做服务端补推是反模式**：用户会看到数据「跳了一段」，
  比完全不更新更难发现。所以 `resumeFrom` 对超上限/丢游标一律返回 `full-refresh`，
  而不是补最近一段留下缺口。

## 确定性重放（验收硬约束）

- 事件 id 是**每用户单调递增整数**，由共享日志在 append 时分配，只追加不改写；
- `readAfter(userId, lastId)` 是纯读：返回 `id > lastId` 的升序切片，不修改状态；
- 因此**同一段断线重放两次得到 `deepEqual` 的事件序列**
  （测试「同一段断线重放两次得到完全相同的事件序列」对日志读、`resumeFrom` 计划、
  以及两个客户端各自消费三种层面都做了断言）；
- 发布侧 `dedupKey` 幂等 append、客户端 `deliver` 按 id 去重保序，保证重放与在线推送
  重叠时不重复入账。

## 传输方式对照与选型

用 `transportMetrics` 对默认看板画像（10 000 客户端、舰队 20 事件/s、轮询 5 s、
RTT 50 ms）各算一次实时性与连接成本，`rankTransports` 归一化加权（实时性权重 0.6）：

| 传输 | 期望延迟（实时性） | 服务端每秒处理量（成本） | 低谷行为 |
|------|------------------|------------------------|----------|
| **长连接推送 SSE** | **100 ms**（产生即推） | **≈353 帧/s**（心跳 333 + 事件 20）+ 10 000 条常驻连接 | 3 分钟静默只有 6 帧心跳 |
| 客户端轮询（5 s） | **2 550 ms**（`5000/2 + 50`，平均等半个周期） | **2 000 请求/s** | 3 分钟静默 = 36 次全空轮询 |

两项指标推送都占优，`chooseTransport()` 结论为 `push-sse`（与仓库 `sse/` 模块的
线格式、`Last-Event-ID` 机制一致；浏览器 `EventSource` 重连会自动带 `Last-Event-ID`
头）。打分是真实模型而非预设结论：测试「心跳过密且只看成本时轮询反超」验证了当
心跳间隔压到 1 s 且 `realtimeWeight=0` 时轮询在成本轴胜出——选型随约束变化。

## 代码地图

- `src/realtime.mjs`
  - 心跳：`chooseHeartbeatIntervalMs` / `heartbeatDue` / `watchdogTimeoutMs` /
    `createIdleTimer` / `heartbeatFramesPerSec` / `quietGapRequests`
  - 补推：`estimateMissingCount` / `averageIntervalMs` / `replayCapFromDelayBudget` /
    `decideResume` / `resumeFrom`
  - 存储与拓扑：`createSharedEventLog` / `createReplicaLocalLog` / `fnv1a` /
    `stickyReplica` / `routeReconnect` / `createCluster` / `createDashboardClient`
  - 选型：`TRANSPORT_PROFILES` / `transportMetrics` / `rankTransports` / `chooseTransport`
  - 口径常量：`CONCLUSIONS`
- `test/realtime.test.mjs`：40 个用例，`node --test`（或 `npm test`）全绿。

## 落地清单（生产映射）

1. 网关/代理（nginx `proxy_read_timeout`、LB 空闲超时等）取**最小值**配置；
   SSE 服务端每 30 s 发一帧 SSE 注释心跳（`: ping\n\n`），并把该值做成可配置项，
   调整时满足 `h ≤ T_min/2`。
2. 客户端维护最后事件 id；`EventSource` 重连自动带 `Last-Event-ID`；
   再加 60 s 无字节看门狗主动判定半开。
3. 服务端重连处理：从共享日志按游标读后续事件；按 `D/Ī` 监控预期补推量，
   实际条数超过延迟预算上限（默认 100）或游标过期 → 响应 `refresh` 指令，
   客户端走全量快照重建。
4. 事件写入共享存储（带 TTL/保留窗口，窗口要大于「最长可接受断线 + 重连」）；
   副本无状态化，可叠加按用户粘性路由作为本地热缓存。
