# gateway

边缘网关层：变化维度由应用声明一份，网关透传并按同一份声明建缓存键。

`node --test gateway/test/gateway.test.mjs`

## 为什么有这个模块

事故里维度声明在网关配置和应用代码各写了一遍。应用后来把设备类型加进 `Vary`，
网关配置里的维度表没有同步，两处不一致：网关按自己的表（只有语言）存键，
应用按自己的声明（语言加设备）算内容。同语言、不同设备的请求在网关共用一个键，
设备维度的串内容在边缘再次发生。

收敛方式是单一来源：应用声明 `Vary`，网关不维护第二份维度表，只透传应用声明。

## API（`gateway/src/gateway.mjs`）

```js
import { createGateway } from './src/gateway.mjs';

const gateway = createGateway({
  appVary: 'Accept-Language, X-Device-Type', // 应用声明，维度唯一来源
  ttlMs: 1000,
  now: () => Date.now(),
  upstream: async (request) => ({           // 回源到应用
    status: 200,
    headers: { Vary: 'Accept-Language, X-Device-Type' },
    body: renderHome(request.headers),
  }),
});

const res = await gateway.handle({ url: '/', headers: requestHeaders });
// res = { status, headers, body, cacheStatus: 'HIT' | 'MISS' }
```

- `handle(request)`：底层是 `cache.createVaryCache`，键维度直接取 `appVary`；
  响应的 `Vary` 头原样透传，应用漏带时用同一份声明补齐。
- `appVaryHeader()`：返回网关实际使用的规范化声明，与应用一致。
- `checkDeclaration(gatewayOwnedVary)`：把网关旧配置里自留的维度表与应用声明比对，
  透传 `vary.declarationDrift` 的结果 `{ consistent, missingAtGateway, extraAtGateway }`。
- `stats()`：底层维度缓存的计数与命中率。
- 缺少 `appVary`、`upstream` 不是函数、声明为 `*` 时构造直接抛错。

## 验证覆盖

`gateway/test/gateway.test.mjs` 覆盖 HIT/MISS 计数、`Vary` 透传与补齐、
四个语言/设备桶互不串、两类声明漂移检出、统计一致与快速报错。
事故端到端链路在 `cache/test/vary-incident.test.mjs` 的网关用例和 `cache/verify.mjs`
检查 8–10 中复现与验证。
