# cache

缓存原语与按 Vary 维度分键的 HTTP 缓存。

`node --test` 跑自检；事故链路的独立硬断言验证：`node cache/verify.mjs`
（退出码 0 且写出 `cache/verification-results.json`）。

## `createCache`（`cache/src/cache.mjs`，原有）

通用 TTL 键值缓存：`get(key, loader)` 首次穿透加载、TTL 内命中、并发同键合并加载、
`invalidate(key)` 删条目并递增版本号、`set`、`size`、`versionOf`。原有 10 个测试保持不变。

## `createVaryCache`（`cache/src/vary-cache.mjs`，新增）

面向首页这类“同一地址、内容随请求头变化”的场景。构造时传入应用唯一声明的维度：

```js
import { createVaryCache } from './src/vary-cache.mjs';

const cache = createVaryCache({
  vary: 'Accept-Language, X-Device-Type', // 应用声明的 Vary，也是建键维度
  ttlMs: 1000,
  now: () => Date.now(),                  // 可注入时钟
});

const html = await cache.get(
  { url: '/', headers: { 'Accept-Language': 'en-US', 'X-Device-Type': 'mobile' } },
  async (request) => renderHome(request), // loader 收到请求对象
);
```

内部用 `vary.buildCacheKey` 生成复合键：`/::vary::accept-language=en-US&x-device-type=mobile`。
语言或设备取值不同就是不同条目，第一个中文用户的缓存不会再被海外用户命中。
`Vary: *` 在构造时直接抛错。

方法：

- `get(request, loader)`：返回值；`request` 可以是 `{ url, headers }` 或地址字符串。
- `getWithMeta(request, loader)`：返回 `{ value, cached, key }`，`cached` 标明本次是否命中。
- `keyFor(request)`：查看复合键。
- `stats()`：计数与比例，字段如下。
- `invalidate(request)` / `invalidateKey(key)` / `size()` / `varyHeader()`。

统计口径（`stats()`）：

| 字段 | 式子 / 含义 |
|---|---|
| `requests` / `hits` / `misses` / `loads` | 请求数、命中数、未命中数、实际回源次数（并发合并后） |
| `hitRate` | 请求口径命中率 `hits / requests` |
| `totalKeys` | 累计出现过的复合键数 |
| `effectiveKeys` | 至少产生过一次命中（被第二个请求复用）的键数 |
| `keyRatio` | 题面式子：有效键数 / 总键数 `effectiveKeys / totalKeys` |
| `liveEntries` | 当前未删除的条目数 |

纯函数 `hitRate(hits, requests)` 与 `effectiveKeyRatio(effectiveKeys, totalKeys)`
在分母为 0 时返回 0。

## 事故验证数据（`cache/verify.mjs`）

- 基线 URL 单键：中文桌面首访后，英文移动请求拿到中文桌面副本；TTL 到期由英文请求回源后，
  中文请求又拿到英文移动版，污染方向随回源者翻转。
- 修复后四桶各 10 次共 40 请求：4 次回源、36 次命中，`hitRate = 0.9`，
  `totalKeys = 4`、`effectiveKeys = 4`、`keyRatio = 1`。
- 60 个用户各访问一次、四个维度桶均匀分布：只按语言+设备分键时 56 次命中
  （`hitRate = 56/60`，`keyRatio = 1`）；把 `X-User-Id` 加入维度后变成 60 键 0 命中
  （`keyRatio = 0`），降幅超过两成，`evaluateDimensionChange` 给出复查信号；
  移除用户标识后同流量恢复。
- 把 10 个请求头（含 `X-Request-Id`、`Authorization`、`Cookie`）全部塞入维度：
  20 个请求产生 20 个键、0 命中，内容却完全相同，对应“每请求一个缓存键”的反例。

测试文件：`cache/test/vary-cache.test.mjs`（单元）、
`cache/test/vary-incident.test.mjs`（事故端到端）。
