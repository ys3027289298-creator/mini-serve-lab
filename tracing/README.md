# tracing

`node --test` 跑自检。

- `createTracer`：span 嵌套、`selfTime`（减子 span 区间并集，重叠不重复扣）、`slow`。
- `createTailSampler`：尾部采样，整条 trace 先缓冲、结束时决定，`budgetBytes` 是硬上界（超了淘汰最老的未完成 trace）。
- `bufferMemoryBound({ rps, spansPerRequest, spanBytes, latencySec = 1 })`：缓冲上界 = rps × 平均 span 数 × 单 span 字节 × 在途窗口秒数。
- `createStratifiedSampler` / `stratifiedWeight` / `weightedPercentile`：按请求类型分层，层内权重 = 该层总请求数 / 该层采样数，据此还原 P99。
