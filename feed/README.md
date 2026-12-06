# feed — 比价站商品馈送事故修复

比价站按我们的**偏移分页**接口遍历商品，抓取期间有新商品前插，偏移整体后移，
第二页开头的批次被跳过、后续页重复——比价站侧约一半商品显示缺货（实际有库存），
一周流量掉两成。本模块是这次事故的完整修复与验收：

| 题面问题 | 修复 | 代码 |
|---|---|---|
| offset 在新增时重复/遗漏 | 改为**复合稳定键游标分页** `K=(createdAt,id)`，下一页起点 = 上页末条键之后 | `../pagination/src/pagination.mjs` `cursorPageStrict` / `compareSortKey` |
| 游标编码业务字段，变更后旧游标失效、抓取静默从头 | 游标键**精确匹配**判失效，返回 `CURSOR_INVALID` + HTTP 410；遍历器显式 fail/restart | `feed/src/api.mjs` `FeedCursorError` / `traverseFeed` |
| 响应没有总数，游标算总数要么全扫要么不准 | 表统计**采样密度**估算 `T̂=ρ·B`，响应带 `totalEstimated:true` 与来源，误差门 20% | `feed/src/stats-total.mjs` |
| 高并发抓取打满数据库，无限流 | **按来源**限流：`X-Source-Id` 等头标识优先，无头按 IP 兜底，每源独立滑动窗口，429+Retry-After | `../ratelimit/src/source-ratelimit.mjs` |
| 首页链接带会话参数，被比价站当成路径一部分 | 剥离查询串/路径矩阵里的会话参数，只保留业务与游标参数 | `../link/src/link.mjs` `stripSessionParams` / `canonicalPublicUrl` |
| 偏移 vs 游标取舍 | 同一漂移剧本各算实现成本与数据完整性，按指标选 **cursor**；只加 total 不修分页是反例 | `feed/src/strategy.mjs`、`feed/src/drift.mjs` |

设计推导、形式化式子与逐条对应见 [`FEED-FIX-DESIGN.md`](./FEED-FIX-DESIGN.md)。

## 运行

```bash
node --test                          # 全仓库自检（含本模块 25 个用例 + 基础模块新增用例）
node feed/verify.mjs                 # 硬断言验收，写 feed/verification-results.json，失败退出码 1
```

最近一次验收（`feed/verification-results.json`）：14/14 通过；
三条误差门 `paginationErrorRate=0`、`cursorInvalidationErrorRate=0`、
`totalEstimateErrorRate=0.024`（均 ≤ 0.20）；两次重放序列与集合完全一致。

## 文件

- `src/products.mjs` — 确定性商品库/存储：写入顺序复合键、业务更新不动排序键、表统计快照与查询计数。
- `src/stats-total.mjs` — 块采样密度估算、`pg_class.reltuples` 路径、相对误差与两成门。
- `src/drift.mjs` — offset/cursor 漂移仿真、双次重放、旧静默续抓反例。
- `src/strategy.mjs` — 成本清单 + 完整性对照 + `chooseStrategy()` 决策。
- `src/api.mjs` — `createFeedAPI` 请求处理器（路由/限流/错误契约/干净链接）与 `traverseFeed` 参考抓取遍历器。
- `test/feed.test.mjs` — 单元与 API 契约（12 例）。
- `test/incident.test.mjs` — 题面验收场景（13 例）。
- `verify.mjs` — 不依赖测试框架的 14 项硬断言。

## 接线到 node:http（示意）

```js
import { createServer } from 'node:http';
import { createFeedAPI } from './feed/src/api.mjs';
import { createProductStore, makeProducts } from './feed/src/products.mjs';
import { createSourceRateLimiter } from './ratelimit/src/source-ratelimit.mjs';

const store = createProductStore(makeProducts(2000));   // 生产环境换成带 (created_at,id) 索引的表
const limiter = createSourceRateLimiter({ limit: 60, windowMs: 60_000 });
const api = createFeedAPI({ store, limiter, linkBase: 'https://shop.example' });

createServer(async (req, res) => {
  const body = await drain(req);                       // 如有 POST body；GET 列表不需要
  const out = await api.handle({ method: req.method, url: req.url, headers: req.headers, ip: req.socket.remoteAddress });
  res.writeHead(out.status, out.headers);
  res.end(JSON.stringify(out.body));
}).listen(8080);
```

生产 SQL 对应：

```sql
-- 复合稳定键与游标范围扫描（键 = 写入时间 + 唯一主键）
SELECT id, sku, name, price, stock, status, created_at
FROM products
WHERE (created_at, id) > ($1, $2)
ORDER BY created_at ASC, id ASC
LIMIT 50;

-- 近似总数：直接读统计信息，不要 COUNT(*) 全扫
SELECT reltuples, relpages FROM pg_class WHERE relname = 'products';
-- 或由 ANALYZE 的块采样密度估算：T̂ = avg(rows per sampled block) * relpages
```

抓取方契约：首页 `GET /products?limit=50`；之后始终跟随响应里的 `nextCursor`
（或 `Link: rel="next"`），直到 `hasMore=false` / `nextCursor=null`。
收到 `410 CURSOR_INVALID` 时**不要**拿着旧游标静默继续：记录失效、开新一轮从
`cursor=null` 重抓（`traverseFeed(mode:'restart')` 把这次重启显式计数）。
`total` 仅作进度参考，且 `totalEstimated=true` 时它是统计估算。
