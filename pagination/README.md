# pagination

分页模块：offset 与复合游标两套接口，以及新旧并存期的下线判据和跳页估算。

`node --test` 跑全仓自检（本模块用例在 `test/pagination.test.mjs` 与
`test/keyset-pagination.test.mjs`）。

定量核验（三个结论的数字与 20 万行双遍不重不漏）：

```bash
node pagination/verify.mjs
```

设计说明与实测数字见 `PAGINATION-DESIGN.md`，机器可读结果在
`verification-results.json`。

核心导出：

- `offsetPage` / `clampLimit`：传统 offset 分页（老客户端并存期保留）。
- `encodeCursor` / `decodeCursor` / `cursorPage`：原有标量键游标，行为不变。
- `encodeKeysetCursor(time, id)` / `decodeKeysetCursor`：复合游标
  base64url(`createdAt秒:自增id`)，长度上界 `keysetCursorMaxLength()` = 40。
- `keysetPage(rows, { cursor, limit, direction })`：`(created_at, id)` 全序
  keyset 分页，二分定位，支持 asc/desc。
- `keysetWhereClause(cursor, …)`：对应的 SQL 谓词、参数、ORDER BY 与索引 DDL。
- `shouldRetireOffset({ oldClientRatio, cadence })`：offset 下线判据，
  阈值 forced 0.10 / gradual 0.01 / mixed 0.05。
- `estimatePageAnchor` / `jumpToPage`：第 N 页的排序键估算 + 前后修正。
