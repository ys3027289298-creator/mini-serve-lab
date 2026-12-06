# pagination

分页原语：offset 切片、标量 cursor 往返，以及事故修复用的**复合稳定键严格游标**。

`node --test` 跑自检（`pagination/test/pagination.test.mjs` 基线 13 例 +
`pagination/test/cursor-strict.test.mjs` 加固 12 例）。

## 基础

- `clampLimit(limit, def=20, max=100)`：页大小合法化与封顶。
- `offsetPage(items, { offset, limit })`：偏移分页，返回 `{ items, next, total }`。
  注意 offset 在数据新增时会重复/遗漏（见 `../feed/FEED-FIX-DESIGN.md` 第 2 节），
  保留它用于兼容旧抓取方与对照实验。
- `encodeCursor/decodeCursor`：base64url JSON 游标。
- `cursorPage(sorted, { cursor, limit }, keyOf)`：单键游标（旧契约，保持不变）。

## 严格游标（事故修复）

排序键由写入顺序定出，必须唯一且稳定：

```js
import {
  productSortKey,        // K(p) = [p.writeSeq ?? p.createdAt, p.id]
  compareSortKey,        // 元组逐段数值比较（不能用数组 >）
  sortByKey,             // 按复合键排序，得到唯一全序
  encodePageCursor,      // 版本信封 { v:2, k:K }
  decodePageCursor,      // -> { ok:true, key, version } | { ok:false, code }
  cursorPageStrict,      // -> { ok:true, items, nextCursor, hasMore }
                         //    或 { ok:false, error:{ code:'CURSOR_INVALID'|'CURSOR_MALFORMED', ... } }
  CURSOR_INVALID, CURSOR_MALFORMED,
} from './src/pagination.mjs';
```

关键语义：游标里的键必须在当前数据中**精确找到锚点**；找不到（业务字段变更、
行删除）返回 `CURSOR_INVALID`，调用方显式处理，绝不静默从头。
下一页起点恒为「上一页末条键之后的第一条」：`start = anchorIdx + 1`。

端到端场景、漂移仿真与验收见 [`../feed/`](../feed/README.md)。
