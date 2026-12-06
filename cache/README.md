# cache

进程内缓存：TTL、穿透保护（并发只加载一次）、写后失效、版本号防脏读。

`node --test` 跑自检（`cache/test/cache.test.mjs`）。

## 查询维度的键与请求合并共用同一份构造

事故中缓存键曾经只有接口名（TTL 60s），合并层修好租户键之后，缓存仍会让
所有人在 60s 内拿到第一个人的结果。现在查询入口的键直接复用
`coalesce/src/key.mjs` 的 `buildQueryKey`——与 `coalesce` 合并键是**同一份
构造逻辑**，AST 中的全部区分性字段（含租户）都进入缓存键：

```js
import { createCache } from './src/cache.mjs';

const cache = createCache({ ttlMs: 60_000 });
const key = cache.queryKey('GET /api/orders', { tenantId: 't1', userId: 'u1' });
// key === buildQueryKey('GET /api/orders', { tenantId: 't1', userId: 'u1' })
// 且与 createQueryCoalescer({ api, query }).run(...) 内部使用的键逐字节相同

const orders = await cache.getQuery(
  'GET /api/orders',
  { tenantId: 't1', userId: 'u1' },
  () => loadOrders()
);
cache.setQuery('GET /api/orders', query, value);
cache.invalidateQuery('GET /api/orders', query);
```

旧的字符串键 API（`get(key, loader)` / `set` / `invalidate` / `versionOf`）
保持不变，原有 10 个用例不受影响。
