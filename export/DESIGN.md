# export —— 大导出 OOM：流式背压 / 网关透传 / 断连取消 / 交付形态选型

对应故障：导出功能上线后偶发**服务整体 OOM**，内存监控上看不出是谁在用。排查沿
「应用实现 → 流式生命周期 → 网关缓冲 → 客户端断连」四段展开，本模块把每一段的
对策都写成可执行、可自检的逻辑与真实 HTTP 管线（`src/export.mjs`），
`test/export.test.mjs` 里 44 个用例锁定行为与数值口径；`scripts/measure.mjs`
可复算全部数字。

## 三个结论（口径与题设锚点一致，误差在两成内）

| # | 结论 | 取值 | 式子与来源 |
|---|------|------|-----------|
| 1 | **单行序列化字节数** | **4 096 B（4 KiB）/ 行**（canonical 29 列宽行实测 **4 516 B**，偏差 +10.3%） | 题设锚点「50 万行时大对象占几个 G」+ 题设式子 `峰值内存 = 行数 × 单行序列化字节数`。取含商品明细/物流轨迹/客服记录三段 JSON 的真实宽订单行为口径，规划值向上取整到 4 KiB；`CANONICAL_ROW_BYTES` 由模块加载时实测，测试断言其落在 4 KiB 的 ±20% 内 |
| 2 | **流的分块大小** | **65 536 B（64 KiB）/ 块**，规划口径合 **16 行/块**（`CHUNK_ROWS = 65536 / 4096`） | 与 Node 文件流 `highWaterMark`、常见代理/套接字刷写块同量级：足够摊薄序列化与系统调用，又把慢消费者和网关的在途内存压到一块。块是传输层字节块，可切断 UTF-8 字符，重组逐字节一致 |
| 3 | **网关转发策略** | **按响应头识别流式导出并透传**（`header-driven-stream-passthrough`）：命中 `X-Accel-Buffering: no` 或 `X-Export-Stream: 1`，或 `Content-Type: text/csv` + `Transfer-Encoding: chunked` → 逐块转发、不攒体（等价 nginx `proxy_buffering off`）；否则沿用默认整响应缓冲 | 网关默认缓冲整个响应，应用流式到网关退化成「攒完再发」，内存从应用挪到网关。策略由 `decideGatewayForwarding(headers)` 单一决策，`forwardThroughGateway` 用同一套头跑缓冲/透传两种模型 |

三个值在 `src/export.mjs` 的 `CONCLUSIONS` 单一出处导出，测试
「验收口径：三个结论落在题设锚点的两成容差内」锁定。

### 内存账（`node export/scripts/measure.mjs` 实跑输出）

```
500_000 × 4_096            = 2_048_000_000 B ≈ 2.05 GB（1.91 GiB）  ← 题设式子的序列化口径
canonical 实测 4_516 × 50万 ≈ 2.26 GB
× 堆放大系数 2.5（对象图/字段字符串/拼接副本）= 5_120_000_000 B ≈ 5.12 GB（4.77 GiB） ← 事故现场的「几个 G」RSS
4 个并发导出聚合            = 8.19 GB（单份峰值不随并发下降，聚合 ×并发）
流式驻留上界（500 页×4KiB + 2 块×64KiB + 连接缓冲）= 2_244_608 B ≈ 2.14 MiB
全量 / 流式驻留倍数          ≈ 912×（函数 `memoryBloatRatio`）
网关：缓冲模式滞留整个 2.05 GB；透传模式滞留 ≤ 64 KiB（放大倍数差 31 250×）
```

题设说「这个值不随并发下降」：`fullAssemblyPeakBytes({rows, concurrency})` 里
**单份**峰值恒为 `rows × b`，并发只让进程内出现 c 份（聚合线性放大）。流式的
`streamingResidentBytes` 式子里没有 `rows`，所以内存不再随行数涨。

## 流式正确性：三个必做的生命周期动作

改成流式只解决了「内存随行数涨」，却引入空文件/截断与断连泄漏，模块逐一对应：

1. **等消费者确认，不能写完就关**。`pumpToWritable` 对每个块调用 `writable.write`：
   返回 `false`（内核/对端缓冲满）就等 `'drain'` 再继续；全部块写完才 `end()`，
   并等待 `'finish'`（字节已交给传输层）才宣告完成。另有显式的
   `createAckedPipe({maxBufferedBytes})` 有界确认管道：生产者在途字节超容量时
   等待消费者 `read()` 腾位——取走即确认。测试用真实 `Writable`（`highWaterMark:16`
   + 1ms 写延迟）验证慢消费者下仍完整不丢。
2. **网关按响应头透传**。`buildExportResponseHeaders()` 固定输出
   `Content-Type: text/csv; charset=utf-8`、`Content-Disposition: attachment`、
   `X-Accel-Buffering: no`、`X-Export-Stream: 1`、`Cache-Control: no-store`，
   且不设 `Content-Length`（HTTP/1.1 自动 chunked）。`decideGatewayForwarding` /
   `inspectStreamHeaders` 据此决策；`forwardThroughGateway` 的对照实验证明：
   透传模式下源在 gate 处暂停时下游已收到前两块，缓冲模式下源结束前下游一块
   都收不到、结束时才收到整个 body。nginx 样例见
   `gateway/nginx-export.example.conf`（`proxy_buffering off` +
   `proxy_read_timeout 3600s` 覆盖慢客户端长导出）。
3. **监听连接关闭并停生产端**。`createExportRequestHandler` 在 `req`/`res` 的
   `'close'` 上判断 `!res.writableFinished`（正常完成时 close 晚于 finish，不误杀），
   触发 `cancelToken.cancel('client-disconnect')`；`createExportChunkSource` 在
   页边界与每个块边界检查令牌，取消按正常结束迭代（不当故障抛）。`res`/`req` 的
   `'error'` 也联动取消并挂监听，避免断连后写已销毁响应产生未捕获异常；close 事件
   去重，生命周期事件只发一次。真实 loopback 测试：客户端收 256 B 后 `destroy()`，
   服务端发出 `connection-close`、取数停在第 2 页（50 页 ×15ms 的页延迟画像下
   `settledPages < 10` 且 150ms 内不再翻页），随后第二次完整导出内容逐字节正确。

断连泄漏的量化对照（`simulateClientDisconnect`，客户端在 1 万行处断开）：

| 模式 | 停止位置 | 峰值积压 |
|------|---------|---------|
| 不监听关闭（反例） | 写到 500 000 行 | **2 007 040 000 B ≈ 1.87 GiB**（49 万行没人读） |
| 监听关闭、页边界停 | 10 500 行 | **2 048 000 B = 一个取数页**（相差 980×） |

## 确定性硬约束：同一份数据导出两次必须同样大小

- 输出只由 `rows` 与固定 `EXPORT_COLUMNS` 列序决定；canonical 数据与
  `createCanonicalRows(n)` 全部是常量/定宽编号派生，**不含时间戳、随机数、
  请求 id** 等易变字段（文件名固定 `export.csv`，也不把导出时刻写进文件）。
- 分块器是纯字节定长切块，边界只取决于字节流，因此同一数据两次流式导出的
  块数、每块长度、拼接结果完全一致。
- 测试在三个层面断言「两次相同」：纯 `serializeCsv` 两次 `deepEqual` +
  `Buffer.byteLength` + sha256；经 `createExportChunkSource` 流式两次的拼接
  字节、块数、指纹一致；真实 HTTP 服务两次 GET 的响应体长度与 sha256 一致，
  且都等于 `serializeCsv` 期望全文（无空文件/截断）。

## 两种交付形态对照与选型（各算一次资源占用与实现成本）

`approachMetrics(kind, profile)` 在默认画像（50 万行 × 4 KiB、单连接出口
20 MiB/s、文件链接保留 20 份制品、网关可透传）下各算一次；
`rankExportApproaches` 用「候选最优值/本方案值」把两轴归一到 (0,1]，
按资源权重 0.6 / 实现权重 0.4 加权（与仓库 `realtime.rankTransports` 同口径）：

| 形态 | 应用峰值内存 | 网关峰值内存 | 持久化存储 | 长连接 | 实现成本 | 资源分 | 实现分 | 总分 |
|------|------------|------------|-----------|--------|---------|-------|-------|------|
| **流式返回 `stream-direct`** | ≈ 2.1 MiB（一页+两块） | 64 KiB（透传） | 0 | 1 条/导出，全程约 98 s（20 MiB/s）；2 MiB/s 慢客户端约 16 min | 21 分（8 项机制 effort 15 + 排障复杂度 6） | 1.000 | 0.857 | **0.943 ✅** |
| 文件+下载链接 `file-link` | ≈ 2.1 MiB（流式写制品） | 0（下载走存储/CDN 签名 URL） | 20 × 2.05 GB ≈ **40.96 GB** | 应用侧无长连接 | 18 分（8 项机制 effort 16 + 排障复杂度 2） | 0.000055 | 1.000 | 0.400 |

结论：**默认「最大导出量 50 万行 + 交互导出 + 网关可配」画像选流式透传**——
OOM 是资源事故，资源轴权重最高且流式在内存与存储上都是有界/零额外占用；
文件+链接把生产与消费解耦、可轮询/重试/Range 续传、故障状态显式可排查，
代价是任务状态持久化、制品存储、签名 TTL、TTL 清理与容量配额一整套子系统。

模型是真权衡而非预设结论，测试锁定两个翻转：

- `chooseExportApproach({ resourceWeight: 0, implementationWeight: 1 })`
  （只比实现/排障成本）→ **文件+链接反超**（18 < 21，流式的并发正确性
  bug 间歇性、难排查，正是题面「实现复杂、出错难排查」的成本）；
- `chooseExportMode({ maxRows, gatewayStreamReady: false })`：网关改不了、
  只能缓冲时，应用层流式等于把内存挪到网关，此时直接选
  `file-download-link`（下载走对象存储签名链接，不经应用网关转发体）。

选型入口 `chooseExportMode` 按「最大导出量」定档：全量峰值
`maxRows × b ≤ 256 MiB` 预算才允许全量装配（约 ≤ 6 万行）；超预算且网关
就绪 → 流式透传；网关不可透传或要求离线解耦 → 文件+链接。

### 关键取舍

- **分块大小**：块大 → 序列化/系统调用摊薄好，但背压队列与网关滞留大、
  慢客户端下取消延迟高；64 KiB 是中间口径，且与 4 KiB 行口径正好 16 行/块。
- **心跳/超时类比**：导出连接也要覆盖长时长，nginx `proxy_read_timeout`
  给到 3600s，否则慢客户端会被网关按空闲掐断（表现为截断）。
- **全量 vs 流式**：全量简单、无并发生命周期问题，但峰值 `N×b` 硬顶数据量，
  只适合 `chooseExportMode` 预算内的小导出；流式内存恒定但背压/取消/网关契约
  任一环节做错都会变成空文件、截断或内存搬家，所以每个环节都有测试与
  可观测事件（`onEvent`：chunk / pump-result / connection-close / error）。
- **反例**：只在应用层做流式、不改网关，内存从应用 OOM 变成网关 OOM
  （`approachMetrics('stream-direct', {gatewayMode:'buffer'})` 的
  `gatewayPeakBytes = 2.05 GB` 复现）；只做网关透传而不做断连取消，
  慢/断客户端仍能把生产端管道写爆（仿真里 2 GB 积压）。三者必须同时成立。

## 代码地图

- `src/export.mjs`
  - 口径常量：`CONCLUSIONS` / `BYTES_PER_ROW` / `CHUNK_BYTES` / `CHUNK_ROWS` /
    `DB_PAGE_ROWS` / `GATEWAY_POLICY` / `CANONICAL_ROW` / `CANONICAL_ROW_BYTES`
  - CSV 与确定性：`csvCell` / `serializeCsvRow` / `serializeCsvHeader` /
    `serializeCsv` / `measureRowBytes` / `createCanonicalRows` / `sha256Hex`
  - 内存账与选型：`fullAssemblyPeakBytes` / `naiveProcessRssBytes` /
    `streamingResidentBytes` / `memoryBloatRatio` / `chooseExportMode`
  - 分块与生产源：`createByteChunker` / `chunkBytesOf` / `createCancelToken` /
    `ExportCancelledError` / `createExportChunkSource`
  - 背压与确认：`pumpToWritable`（drain + finish 门禁）/ `createAckedPipe` /
    `simulateClientDisconnect`
  - HTTP 映射：`buildExportResponseHeaders` / `createExportRequestHandler`
  - 网关：`normalizeHeaders` / `inspectStreamHeaders` / `decideGatewayForwarding` /
    `forwardThroughGateway` / `gatewayMemoryAtScale` / `NGINX_EXPORT_CONF`
  - 形态对照：`IMPLEMENTATION_CHECKLIST` / `implementationCost` /
    `approachMetrics` / `rankExportApproaches` / `chooseExportApproach`
- `test/export.test.mjs`：44 个用例（含 2 个真实 loopback HTTP 端到端：
  双次导出一致性、中途断开取消与服务存活），`node --test` 全绿；
  全仓 `npm test` 524/524 通过（基线 480 + 本模块 44）。
- `scripts/measure.mjs`：打印三个结论、实测行字节、内存账、网关账、
  断连仿真、模式选择与两方案排序。
- `gateway/nginx-export.example.conf`：网关透传落地配置样例。

## 生产落地清单

1. 导出走游标分页（按主键稳定排序，如 `WHERE id > ? ORDER BY id LIMIT ?`），
   强制只读副本；页大小默认 500，按单行实测字节调。
2. 应用用本模块的流式管线：固定列序 CSV + RFC4180 转义；`res` 带
   `X-Accel-Buffering: no` / `X-Export-Stream: 1` / `text/csv`，不设
   Content-Length；泵遵循 drain 背压与 finish 门禁。
3. 网关/nginx 对导出 location `proxy_buffering off`、超时 ≥ 导出时长
   （按 `行数×b/出口带宽` 估，50 万行 20 MiB/s 约 98 s，慢客户端留 1 h）；
   自研网关按 `decideGatewayForwarding` 的头规则逐块转发。
4. 接入连接关闭 → 取消令牌 → 停止翻页；导出指标上报
   （exportId、行数、字节、块数、峰值队列、abort 原因），让「谁在用内存」
   可从监控按导出维度归因，而不是只看进程总 RSS。
5. 超过 `chooseExportMode` 预算、网关无法改造、或需要重复下载/弱网重试的
   画像，走异步任务 + 制品文件 + 签名链接（可对照同仓/姊妹仓 `export` 的
   异步任务实现：状态持久化、链接 TTL 取点击耗时分位、同条件去重、TTL 清理），
   并把制品存储容量与清理任务纳入成本。
6. 容量口径用真实 schema 的单行序列化字节替换 `BYTES_PER_ROW` 规划值
   （`measureRowBytes` 已给出测量方法），用 heap snapshot 标定
   `NAIVE_HEAP_MULTIPLIER`；每次改导出列后重跑 `scripts/measure.mjs` 与
   两成容差测试。
