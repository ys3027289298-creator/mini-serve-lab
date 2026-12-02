# etag

`node --test` 跑自检。

- `strongEtag(body)`：标记 = 内容哈希（SHA-256 截断 128 位，与时间无关）。强校验逐字节等价。
- `listEtag(items, meta)` / `representationEtag(obj)`：摘要覆盖所有影响展示的字段，
  包括 `total`、`next`、`offset`、`limit`、`cursor` 等元数据，不能只哈希 `items`。
- `weakContentEtag(body)`：先做语义规范化再哈希；弱校验宽松，可能把细节差异当未修改，
  不适合承载必须精确下发的字段。
- `compareValidators(scenarios)` / `chooseValidator(summary)`：分别算强/弱的命中率与
  正确性，先按正确性、再按命中率排序选一个。
