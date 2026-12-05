# range

`node --test` 跑自检。

分段下载：区间解析、分段响应、断点续传、完整性校验、中间层缓存区分。三个结论：

1. **区间解析的规则** —— 语法按 RFC 7233 的 `bytes` 单位：`first-last`、`first-`、
   `-suffix` 三种形态；逗号与空白容忍，单个坏项只丢弃该项；单位不是 `bytes` 或
   完全无法解析时返回 `null`（按全量处理），全部区间越界则 `unsatisfiable`（416）。
   多段的响应形态由「客户端是否支持多段」定：默认只回第一段（单段 206），
   只有显式 `allowMultipart` 才拼 `multipart/byteranges`。硬约束是
   **响应体长度 == 请求区间长度**：单段 `end-start+1`，多段等于各帧头的字节数
   加各区间长度之和，`Content-Length` 与实际写出的体逐字节相等（有测试锁定）。
2. **缓存的区分方式** —— 带 `Range` 的请求有两种合规做法：按
   `(资源, 区间, 版本)` 做缓存键（`keyed`），或让分段请求绕过缓存直接回源
   （`bypass`）。绝不允许把某一段响应当成完整资源缓存——这正是本次「后面的用户
   拿到半截文件」的根因。`createRangeCache` 只按区间键存取，命中后再核对区间；
   `cacheKey(resource, null, version)` 与任何区间键不同，整份和半截永不串味。
   `bypass` 模式读不中、写不入，适合上游缓存行为不可控的 CDN 链路。
3. **完整性校验的时机** —— 两层：续传每追加一片先查**连续性**（区间覆盖无空洞），
   这是便宜且必须做的；全部收齐再用资源级强标识（ETag/内容摘要）做**最终校验**，
   避免「续传出来中间缺一块」。资源身份（ETag/版本）贯穿整个传输，
   `If-Range` 不匹配就丢掉已收部分从头上重来，而不是把新旧字节拼在一起。

## 两种实现对照

| | 分段请求（本实现） | 先下整包再校验 |
|---|---|---|
| 弱网体验 | 好：断了从断点续，不重发已收部分 | 差：任一中断都从头开始，弱网下几乎必然再断 |
| 服务端复杂度 | 高：区间解析、响应帧、缓存键、校验时机都要处理 | 低：一条完整流，无需区间逻辑 |
| 中间层风险 | 有：缓存/代理要按区间区分或绕过（已覆盖） | 低：整份响应天然可缓存 |
| 完整性 | 需要显式校验（连续性 + 最终标识） | 天然完整，但代价是整包重传 |

结论：选**分段请求 + 中途连续性与收尾强校验**。体验与流量收益远大于实现成本；
反例「只做断点续传而不校验完整性」不取——续传出来的文件可能中间缺了一块，
`continuity`/`verifyFinal` 就是用来堵这个洞的。

## 用法

```js
// 响应侧：服务端只负责按区间切片，不在这里做 IO
const res = respond({
  size: total, totalEtag: etag,
  rangeHeader: req.headers.range,
  ifRange: req.headers['if-range'],
  allowMultipart: clientSupportsMultipart, // 取决于客户端能力探测
  readSlice: (start, end) => readFromDisk(start, end), // 闭区间
});
// res.status 200/206/416；206 时 res.body.length === Content-Length === 请求区间长度

// 中间层：要么按区间键，要么绕过
const cache = createRangeCache({ bypass: proxyUncontrollable });
cache.put('/files/a', { start: 0, end: 99 }, 'v1', segment, total); // 只存这一段
cache.hit('/files/a', null, 'v1'); // null：不会被当成整份文件

// 客户端续传
const { offset, done } = resumeOffset(req.headers.range, total);
const state = { size: total, received: [...], integrity: etag };
verifyBeforeAppend(state, incoming); // 每片
verifyFinal(state, serverEtag);       // 收尾
```

同一份文件、同一个区间重下两次，`headers` 与 `body` 逐字节相同（快照键
`snapshotKey` 只依赖内容标识与大小，切块 `chunkSize` 只依赖总长，均不以时间/随机为源）。
