# revalidate

缓存重验证两类语义：

1. **HTTP 条件校验**（`src/revalidate.mjs`，基线）：ETag / If-None-Match、
   If-Modified-Since、304 判定、强弱校验与范围请求。
2. **服务端缓存的命中前重验证**（`src/validated-cache.mjs`，临期食品下架事故修复新增）：
   每次命中缓存前先确认校验器是否仍有效；校验器可按刷新间隔回源，
   失效传播延迟上界 = 刷新间隔，间隔由可接受陈旧窗口定出。

`node --test` 跑自检（`test/revalidate.test.mjs` 14 例基线 +
`test/validated-cache.test.mjs` 20 例 + `test/incident.test.mjs` 3 例事故对照）。
事故端到端验证见 [`../cart/verify.mjs`](../cart/verify.mjs) 与
[`../cart/INCIDENT-FIX-DESIGN.md`](../cart/INCIDENT-FIX-DESIGN.md)。

## HTTP 条件校验（基线 API，保持不变）

```js
import { etagMatch, modifiedSince, notModified, canUseRange } from './src/revalidate.mjs';

etagMatch('"a"', '"a"');            // true（W/ 弱前缀忽略，* 匹配任意）
modifiedSince(since, lastModified);  // 秒级精度，服务端修改时间不新于请求时间才命中
notModified(reqHeaders, { etag, lastModified }); // -> { status: 304, by: 'etag'|'date' } | { status: 200 }
canUseRange('W/"a"');                // { ok: false, reason: 'weak' }
```

## 命中前重验证缓存

事故背景：详情页缓存 TTL 6 小时，下架只改数据库状态且不通知缓存，
6 小时内详情照常展示、加购照常成功。修复后的式子：

```
每次命中缓存前：确认 validator 仍有效            （get() 内部强制）
失效传播延迟：  D_propagate <= T_refresh
间隔取值：      T_refresh = refreshIntervalForWindow(W)   // W = 可接受陈旧窗口
```

```js
import {
  createValidatedCache,
  refreshIntervalForWindow,
  propagationDelayBound,
} from './src/revalidate.mjs';

// 模式 A：validatorIntervalMs = 0（默认）—— 每次命中都实时查校验器，
// 下架在下一次读取即生效；代价是每次缓存命中多一次校验查询。
const cache = createValidatedCache({
  fetchValidator: async (sku) => {
    const p = await catalog.getStatus(sku);        // 轻量状态/版本校验器
    return { valid: p.status === 'on_sale', version: p.version, reason: p.status };
  },
});

// 模式 B：校验器快照按窗口刷新 —— 用有界陈旧换校验查询次数
const W = 60_000;                                   // 业务可接受陈旧窗口 1 分钟
const bounded = createValidatedCache({
  ttlMs: 6 * 3600_000,                              // 值 TTL 保留为外层硬兜底
  validatorIntervalMs: refreshIntervalForWindow(W), // = W
  fetchValidator,
  now: () => clock,                                 // 时钟注入，测试确定性
  onEvent: (e) => audit.record(e),                  // validator-invalid / changed / ...
});

const detail = await bounded.get('sku-1', (sku) => catalog.getDetail(sku));
bounded.invalidate('sku-1');                        // 主动失效路径（下架通知接上时用）
bounded.stats();
// { hits, misses, servedAfterRevalidation, invalidDetected, changedDetected,
//   ttlReloads, loads, validator: { confirmations, sourceFetches, localReuses, ... } }
```

裁决规则 `decideValidator(stored, current)`：

| 校验器结果 | 裁决 | 缓存动作 |
|---|---|---|
| `current.valid === false` | `invalid` | 摘除条目，回源 loader 拿最新（下架后详情即 off_shelf） |
| 版本号前进 | `changed` | 回源重载 |
| 校验器无结果/抛错 | `unknown` / 错误事件 | 不赌缓存，直接回源 |
| 有效且版本一致 | `ok` | 再查值 TTL 外层兜底，通过则服务缓存值 |

取舍（题面原话）：**重验证则准，但每次都要查**。`stats().validator`
同时给出 `confirmations`（每次命中一次确认）与 `sourceFetches`（真正回源次数），
测试 `取舍可观测` 用同一组 5 次读取断言：每命中都查时 `sourceFetches = 5`，
间隔模式（时钟不动）时只有 `1`。

反例闭环：`test/incident.test.mjs` 用注入时钟复现基线 `createCache`
在 6 小时 TTL 窗口内始终返回在售、到边界才回源；对照重验证两种模式的传播上界。
