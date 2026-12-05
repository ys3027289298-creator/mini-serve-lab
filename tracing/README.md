# tracing

`node --test` 跑自检（全仓 `npm test` 等价）。

## 基础 span 追踪

`createTracer({ sampleRate, now, rand })`：span 嵌套、`end` 记耗时、`selfTime`、
`slow(threshold)` 按耗时降序、`roots`、`depth`。原有行为保持不变，
`test/tracing.test.mjs` 是基线用例。

## 请求轨迹保留策略（采样 + 慢请求兜底 + 每接口 Top-K + 字段白名单）

事故复盘对应的完整规则在 `src/tracing.mjs` 下半部分，设计与数字推导见
[RETENTION-DESIGN.md](./RETENTION-DESIGN.md)，可复现实验见 `verify.mjs`：

```js
import { selectRetainedRequests, DEBUG_BODY_FIELD_WHITELIST } from './src/tracing.mjs';

const result = selectRetainedRequests(trafficRequests, {
  sampleRate: 0.01,                 // 常规请求的稳定采样率（题面 1%）
  slowThresholdMs: 1000,            // 结论一：慢请求阈值（健康基线 P99.9 整格 + 1s SLO 线）
  slowCapPerEndpoint: 200,          // 结论二：每接口慢请求保留上限，超了留最慢的 200 条
  whitelist: DEBUG_BODY_FIELD_WHITELIST, // 结论三：19 个排查必需的 body 字段
});
result.kept;      // 已做白名单裁剪、可直接落盘的轨迹记录（顺序同输入）
result.keptIds;   // 保留请求 id（重放一致性按它核对）
result.decisions; // 逐条 { diceHit, isSlow, slowRank, slowKept, retained, reasons }
result.stats;     // 总数、骰子命中、慢候选/慢保留/封顶裁掉数、按接口汇总
```

规则：`保留 = 慢通道 Top-K ∨ 稳定骰子命中`。骰子是请求 id 的 FNV-1a 哈希
（`stableRoll`/`stableSample`），不用 `Math.random`，所以同一份流量重放两次
`keptIds` 与条数完全一致；Top-K 平局按 id 全序，乱序重放集合也不变。
`projectRequestForStorage` / `pickWhitelistedFields` 负责把请求体裁到白名单，
口令、令牌、手机号等隐私字段整键丢弃。

复现固定种子回放（12 万请求、含一小时下游变慢窗口，输出
`verification-results.json`，13 条断言）：

```bash
node tracing/verify.mjs
node --test tracing/
```

当前种子下的结论数字：阈值 **1000ms**（与基线 P99.9 推导值偏差 11%）、
每接口上限 **200**（cap 敏感性拐点）、白名单 **19 个字段**；回放折算日存储
200GB（旧 1% 全量体）→ **54.6GB**，重放两次均保留 **2005** 条且 id 序列相同。
