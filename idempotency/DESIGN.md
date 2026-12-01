# 下单接口幂等改造：三个决策与两种存放的实测对照

> 场景：代码审查发现下单接口直接写库、没有幂等键。作者理由是「前端禁用了按钮，不会重复提交」。
> 结论先行：**该理由不成立**，方案按「客户端生成键、服务端只去重」落地，并用可执行测试与对照实验锁定全部验收条件。

---

## 0. 为什么「禁用按钮」挡不住重复下单

禁用按钮只拦截了一条路径——用户对按钮的点击事件。另外三条重发路径**都不经过按钮**：

1. **客户端超时重发**：服务端已受理甚至已下单，但响应在网络上丢失/超过客户端超时阈值，客户端按重试策略用同一请求重发；
2. **网关/代理重试**：网关在 504/连接重置等情况下自行重试上游，请求在服务端看来是两次合法 POST；
3. **用户刷新页面后重提**：刷新清空了 JS 内存里的按钮状态与禁用标记，表单重新提交。

这三条路径的共同特征是：**请求体相同、且都可能携带（或应当携带）同一个幂等键**。因此幂等键必须由客户端生成并随请求带上（推荐 HTTP 头 `Idempotency-Key`，本仓实现同时接受体字段），服务端只负责按键去重。按钮禁用可以作为体验层的辅助，不能作为正确性手段。

---

## 1. 三个数（三个决策）

### 1.1 键的生成时机：用户点击「下单」的那一刻，在客户端生成一次

实现见 `src/key.mjs`：

```js
export function generateIdempotencyKey({ rng = randomUUID } = {}) {
  return `idem_${rng()}`;          // 默认 rng = node:crypto.randomUUID（128bit 随机）
}
// click() 时 createOrderIntent() 生成并写入 sessionStorage 式持久化；
// submit() / 重试 / restore()（刷新）只读取 intent.idempotencyKey，绝不重新生成。
```

要点：

- **时机是点击，不是提交**。若在 `submit()` 里才生成键，那么每次超时重试都会造出一个新键，服务端看到的是不同键，幂等等于没有。
- **键里不能带时间戳、不读客户端时钟**。否则用户改系统时间（或设备时钟漂移、NTP 回拨）会让同一业务动作在不同时刻算出不同键，同一串请求永远无法被去重。键是纯随机数（UUIDv4），与时钟零耦合；测试 `key.test.mjs` 中把 `Date.now` 分别拨到 0 和 `9999999999999`，键的构造结果不受影响，并扫描确认键中不存在 13 位时间戳式连续数字。
- **刷新恢复**：点击时把键存入 `createIntentStorage()`（JSON 字符串，语义对齐 sessionStorage）；刷新后新客户端实例 `restore()` 取回同一键。测试模拟「旧页面 click → 新实例共享 storage → 刷新后重提」，断言所有请求携带同一个键且订单数为 1。
- 服务端 `assertValidKey` 只做长度/类型校验（8–200 字符），不参与键的生成与语义。

### 1.2 结果保留时长：由最长重试窗口定，下界 = 超时阈值 + 退避基数；取值误差 10%（≤ 两成）

实现见 `src/retention.mjs`。

**窗口下界（题目公式）**：客户端从发出请求到收到响应的最长时间是超时阈值 τ；超时后到决定重发之间等待退避基数 b。键必须活到这次重发到达服务端之后：

```
W_low = τ + b
```

保留时长 TTL 必须 `≥ W_low`，否则「重试时键已过期、又下一单」。

**本方案采用的 canonical 客户端策略**（`ORDER_CLIENT_POLICY`，报告与基准共用这一组数）：

| 参数 | 值 | 含义 |
| --- | ---: | --- |
| `timeoutMs` τ | 3000 ms | 客户端请求超时阈值 |
| `backoffBaseMs` b | 1000 ms | 首次重试前的退避基数（复用 `retry` 模块的 `backoff` 定义） |
| `attempts` | 2 | 首发 + 一次同键重发——三条不经按钮的重发路径在时间上都是这一形态 |
| `factor` | 1 | 固定退避，使覆盖窗口恰好等于公式 τ+b |
| `margin` | 0.1 | 在精确窗口上留 10% 调度/时钟余量 |
| `roundToMs` | 100 | 向上取整到 100ms |

于是：

```
W = τ + b = 3000 + 1000 = 4000 ms
TTL = ceil(4000 × 1.1 / 100) × 100 = 4400 ms
相对精确窗口的误差 = (4400 − 4000)/4000 = 10%  ≤ 20%（两成约束）
```

`planRetention()` 把「误差不得超过两成」做成硬约束：`margin > 0.2` 或取整后 `toleranceError > 0.2` 直接抛错；`retention.test.mjs` 对 canonical 值、取整误差、越界拒绝、非法参数均有断言。

**多次指数重试的一般化**：若客户端策略是 `attempts=3, base=1000, factor=2`，最后一次重试的到达时刻按真实退避序列累加为

```
W = (τ + backoff(0)) + (τ + backoff(1))
  = (3000 + 1000) + (3000 + 2000) = 9000 ms
TTL = 9900 ms（同样 +10%）
```

规划器的 `retryArrivalWindow()` 与 `retry/src/retry.mjs` 共用同一套退避公式（抖动按正向上界计入），不存在两处定义漂移。换线上真实 τ/b 时直接 `planRetention({ timeoutMs, backoffBaseMs, attempts, factor })` 即可，两成约束自动校验。

**窗口有效性的可执行证明**（`order-idempotency.test.mjs` 虚拟时钟用例 + 基准 TTL 边界对照）：键在 t=0 创建、TTL=4400；把时钟拨到公式点 t=4000 重放 → 命中 done、订单数恒为 1；拨到 t=4500（超过 TTL）重放 → 产生新订单。10 个对照键全部如此。这说明 TTL 覆盖 τ+b 是两种存储共同的前置条件，也量化了「TTL 配短了会怎样」。

过期锚定在**首次 claim 时刻**（`expiresAt = claimAt + ttlMs`），`commit` 不续期，保证从首发开始计的窗口语义不被慢响应/晚完成打乱。

### 1.3 同键并发：立即返回「已受理」占位（202），客户端按占位响应轮询

实现见 `src/order.mjs` 的 `placeOrder` / `getResult` 与 `pollForResult`，store 裁决三态：

| `begin(key)` 裁决 | 服务端行为 | 响应 |
| --- | --- | --- |
| `claimed`（本请求赢） | 执行唯一一次订单写库，成功后 `commit` 结果；失败 `fail` 删键 | `201 Created` + 订单摘要 |
| `running`（首单处理中） | **不执行下单、不阻塞**，立即返回占位 | `202 Accepted` + `pollUrl` + `pollIntervalMs` |
| `done`（已有结果） | 直接返回已存订单 | `200 OK` + 同一 `orderId`，`replayed: true` |

客户端拿到 202 后按 `pollUrl` 轮询 `GET /orders/idempotency/:key`：`202 processing` 继续等，`200 done` 取同一订单；`404`（键过期/被淘汰）则可用同一键重新提交。

为什么是这个折中，而不是另外两个极端：

- **返回「处理中」错误**：客户端/网关可能把它当失败触发重试，反而放大并发；
- **阻塞等待首单完成**：每个并发重发都占着一个连接，高并发下同键突发会把连接池吃光（本仓 `pool` 模块描述的正是这类占用放大）；
- **202 + 轮询**：占位响应瞬间释放连接，轮询把同步等待变成可调度的轻量查询。实测 30 组「4 个同键并发」中，DB 方案稳定产出 `30×201 + 90×202`，每组最终恰好 1 笔订单；15 组「超时重发与首单处理重叠」全部 `15/15` 轮询到与首单相同的订单号。

执行失败时 `store.fail(key)` 删除记录，同键重试不会被永久「处理中」卡死（有测试：第一次写库抛 500 → 键释放 → 同键重试成功，最终 1 单）。

---

## 2. 两种键存放位置的对照实测

实验脚本：`idempotency/bench/run-bench.mjs`（`npm run bench:idempotency`），机器可读结果 `bench/results.json`，生成表 `bench/BENCHMARK.md`。固定种子 `20261202` 可复现；Node v18.19.1，零依赖。

**测量口径（重要）**：

- **耗时**：真实执行完整 `placeOrder` 代码路径，`performance.now()` 墙钟采样；实验环境没有外部 DB/Redis，存储 RTT 用一组显式建模常量（毫秒）经 `setTimeout` 注入——订单表写入 2ms（两种方案都有、与键存哪无关）；DB 唯一索引 INSERT 2ms / 结果 UPDATE 1ms；缓存单命令 1ms。另跑零延迟变体测得纯本地逻辑开销仅 **3–6 µs/单**，说明代码路径本身不是瓶颈。
- **漏重率**：存储裁决、异步交错、并发、故障注入全部是**真实执行**；每方案 100 个键的对抗电池：顺序重放×40、4 并发突发×30、超时重叠+轮询×15、击穿/重启故障×15。判据：同键最终订单数 > 1 即泄漏。

### 2.1 一次下单耗时（最终记录运行实测，毫秒；完整分布见 `bench/results.json`）

| 存放方案 | 串行中位 | 串行均值 | 并发 p50 | 并发 p95 | 并发 p99 | 纯逻辑中位 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **数据库唯一索引**（选项 A） | **5.539** | 5.521 | 6.088 | 6.801 | 7.171 | 4 µs |
| 缓存+TTL（原子 `SET NX`，B 的加固形态） | 4.465 | 4.433 | 4.955 | 5.309 | 5.347 | 3 µs |
| 缓存+TTL（常规 GET/SET 两段式） | 5.578 | 5.573 | 5.953 | 6.260 | 6.278 | 3 µs |

DB 相对原子缓存的串行中位代价约 **+1.07ms**（建模 RTT 口径，多次运行在 ±0.2ms 内抖动），来自那次唯一索引写相对缓存命令的差异；相对整个下单事务（订单写 + 键写 + 结果更新，数毫秒量级）是同一量级的小开销。常规两段式缓存因为 begin 内要 GET+SET 两次往返，串行耗时与 DB 持平甚至略高。

### 2.2 漏重率（同一对抗电池）

| 存放方案 | 键数 | 泄漏键 | **键级漏重率** | 重复订单数 | 订单级重复率 | 持久性 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **数据库唯一索引** | 100 | 0 | **0.00%** | 0 | 0.00% | 持久 |
| 缓存+TTL（原子 NX） | 100 | 15 | **15.00%** | 15 | 13.04% | 易失 |
| 缓存+TTL（GET/SET 两段式） | 100 | 45 | **45.00%** | 105 | 51.22% | 易失 |

分场景归因（`bench/BENCHMARK.md` 有完整状态分布）：

- **顺序重放两次（题目明文验收）**：三种实现都是 `201→200` ×40，每键 1 单——TTL 内的正常重放本来就该去重，这是基线。
- **4 并发同键突发**：DB 与原子 NX 都是每键 `1×201 + 3×202`、30 键零泄漏（唯一索引 / 原子 NX 是线性化点）；**常规 GET/SET 两段式**因 GET 与 SET 之间存在 RTT 的 await 缺口，4 个请求全部通过 miss 判定，120 个响应全是 201，30 键各下 4 单、产生 90 笔重复订单——这就是题目所说「缓存击穿时会重复」的并发形态。
- **超时重叠 + 轮询**：三种实现都 15/15 轮询到同一订单（202 协议生效）。
- **击穿/重启故障注入**（首单完成后 `cache.flush()` 模拟缓存重启或击穿清空；DB 的 `flush` 是空操作）：缓存两形态各 15/15 键在重放时重新 `201` 下单；DB 15/15 重放 `200` 命中。缓存即使把并发竞态用 NX 消掉，**易失性**（重启、内存压力淘汰、TTL 集中过期）仍会在故障后丢键。

### 2.3 排序规则与选型

排序规则（脚本中显式实现）：**漏重率是资金正确性硬门槛，先按键级漏重率升序；漏重率相同再按串行下单中位耗时升序**。排名：

1. 数据库唯一索引 —— 漏重率 0%，串行中位 5.539ms；
2. 缓存+TTL（原子 NX）—— 漏重率 15%，串行中位 4.465ms（更快但正确性不过关）；
3. 缓存+TTL（两段式）—— 漏重率 45%，串行中位 5.578ms。

**选型：数据库唯一索引作为幂等键的权威存放（选项 A）。**

落地形态（与本仓实现一一对应）：

```sql
CREATE TABLE idempotency_keys (
  idem_key    VARCHAR(200) PRIMARY KEY,   -- 客户端生成的 idem_<uuid>
  state       VARCHAR(16)  NOT NULL,     -- running | done
  result_json JSON,                       -- 订单摘要（orderId 等）
  order_id    VARCHAR(64),
  created_at  BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL             -- now + 4400ms（按线上 τ/b 用 planRetention 算）
);
-- begin：INSERT 幂等行（可与订单 INSERT 放在同一事务）；
--   唯一键冲突 -> 读已有行：done 返回结果，running 返回 202+pollUrl；
-- commit：UPDATE state='done', result_json=...；
-- fail ：DELETE 键行（或依赖状态机+过期回收）。
```

缓存的合理位置是**第二层**：用缓存承接已完成结果的读与轮询（`GET /orders/idempotency/:key` 高 QPS 场景），但去重裁决必须落在 DB 唯一索引上；若用缓存做 claim，也必须是单条原子 `SET NX PX` 且接受其易失性，不能作为唯一去重依据。

---

## 3. 验收条件与证据对照

| 题目要求 | 证据 |
| --- | --- |
| 禁用按钮的三条绕过路径都要覆盖 | `src/client.mjs`（超时重试同键、`restore()` 刷新恢复）；`test/order-idempotency.test.mjs` 客户端链路 2 个用例；基准场景 `concurrent-burst` / `timeout-retry-poll` |
| 幂等键客户端生成并随请求带上，服务端只去重 | `src/key.mjs`、`src/client.mjs`；服务端 `placeOrder` 只消费键（`src/order.mjs`） |
| 键在点击时刻生成、不在提交时刻 | `click()` 生成并持久化、`submit()` 复用；测试断言刷新/重试前后键不变 |
| 键不能带时间戳（改时钟反例） | `key.test.mjs` 时钟篡改 + 13 位时间戳扫描 + 确定性 rng 用例 |
| 保留时长由重试窗口定，下界 τ+b | `retention.mjs` `retryCycleBound` / `retryArrivalWindow`；`retention.test.mjs` |
| 保留时长误差 ≤ 两成 | canonical TTL=4400 vs W=4000，误差 10%；规划器硬约束 + 测试；`ORDER_RETENTION.withinTolerance` |
| 同键并发：已受理占位 + 轮询，不报错不阻塞 | `order.mjs` 202/pollUrl/`pollForResult`；并发测试断言 `201×1 + 202×3` 与轮询同单号 |
| 同一串重放两次给同样订单数 | 三个 store 各一个参数化测试断言 `countByKey(key)===1` 且订单号相同；基准 `acceptance.replayTwiceOneOrder=true`（40×3 组全过） |
| 两种存放各算下单耗时与漏重率，按两项排序选一个 | `bench/run-bench.mjs` 输出 `bench/results.json`、`bench/BENCHMARK.md`；`ranking` 与 `selected='db-unique-index'`；`acceptance.pass=true`，脚本失败时退出码 1 |
| 不破坏既有自检 | 根目录 `npm test`：**221/221 通过**（原 186 + 新增 35），原有 `idempotency.test.mjs` 10 个用例与 `src/idempotency.mjs` 未改动 |

复现：

```bash
npm test                                  # 全仓 221 个 node:test 用例
npm run bench:idempotency                 # 重跑对照实验，刷新 bench/results.json 与 BENCHMARK.md
```

## 4. 交付文件

```
idempotency/
├── DESIGN.md                         # 本报告
├── README.md                         # 模块说明与实测摘要
├── src/
│   ├── idempotency.mjs               # 原有 store/fingerprint（未改，向后兼容）
│   ├── key.mjs                       # 客户端键/点击意图/刷新恢复
│   ├── retention.mjs                 # τ+b 窗口与 TTL 规划（两成约束）
│   ├── stores.mjs                    # DB 唯一索引 / 缓存 TTL（nx|getset + 故障模型）
│   ├── order.mjs                     # 下单服务、202 轮询、订单仓库
│   └── client.mjs                    # 下单客户端（点击/提交/重试/刷新）
├── test/
│   ├── idempotency.test.mjs          # 原有测试（10，未改）
│   ├── key.test.mjs                  # 6
│   ├── retention.test.mjs            # 8
│   ├── stores.test.mjs               # 9
│   └── order-idempotency.test.mjs    # 12
└── bench/
    ├── run-bench.mjs                 # 基准+漏重电池+报告生成（可执行验收）
    ├── results.json                  # 本次实测完整数据
    └── BENCHMARK.md                  # 生成的对照表
```
