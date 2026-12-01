# idempotency

下单接口幂等：客户端点击时刻生成随机幂等键（不含时间戳），服务端按「DB 唯一索引 / 缓存+TTL」两种存放去重，
同键并发立即返回 `202 Accepted` 占位并由客户端轮询结果；结果保留时长按 `超时阈值 + 退避基数` 窗口规划（误差 ≤ 两成）。

`node --test` 跑全部自检（仓库根目录 `npm test` 会跑所有模块，共 221 个测试）。

## 文件

- `src/idempotency.mjs` — 原有内存去重 store 与键指纹（保持向后兼容，原测试不变）
- `src/key.mjs` — 客户端键生成（`idem_` + UUIDv4 随机，无时钟）、点击意图、sessionStorage 式持久化/刷新恢复
- `src/retention.mjs` — 保留时长公式 `W=τ+b`、多 attempt 退避窗口、`planRetention`（强制 ≤20% 误差）与 canonical 策略（τ=3000ms, b=1000ms → TTL=4400ms）
- `src/stores.mjs` — `createDbUniqueStore`（唯一索引原子裁决）与 `createCacheTtlStore`（`nx` 原子 SET NX / `getset` 两段式，含 flush/evict 故障模型）
- `src/order.mjs` — 下单服务 `placeOrder`（claimed/running/done 三态）、`202 + pollUrl`、失败释放键、订单仓库、`pollForResult`
- `src/client.mjs` — `createOrderClient`：`click()` 生成键、`submit()` 用同键经 retry 模块重发（含客户端超时）、`restore()` 刷新恢复
- `test/` — key / retention / stores / order-idempotency 四组新测试 + 原有测试
- `bench/run-bench.mjs` — 两种存放的下单耗时基准 + 100 键对抗漏重电池，产出 `bench/results.json` 与 `bench/BENCHMARK.md`

## 运行对照实验

```bash
npm run bench:idempotency
# 或 node idempotency/bench/run-bench.mjs
```

最近一次实测（Node v18.19.1，种子 20261202；延迟为建模 RTT 口径墙钟采样，重跑有 ±0.2ms 抖动，完整数据见 `bench/results.json`）：

| 存放 | 串行下单中位 | 键级漏重率（对抗电池） |
| --- | ---: | ---: |
| 数据库唯一索引 | 5.539ms | **0%（0/100 键）** |
| 缓存+TTL（原子 NX） | 4.465ms | 15%（缓存重启故障 15/15） |
| 缓存+TTL（GET/SET 两段式） | 5.578ms | 45%（并发击穿 30/30 + 重启 15/15） |

选型：**数据库唯一索引**作为幂等键权威存放（漏重率是资金正确性硬门槛，优先于耗时排序）；缓存只做结果读加速。
完整推导与数据见 [`DESIGN.md`](./DESIGN.md) 与 [`bench/BENCHMARK.md`](./bench/BENCHMARK.md)。
