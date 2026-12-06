# stale

陈旧内容策略模块。最初只有三个通用原语：`decide`（按年龄判 fresh/stale/expired）、
`createRefresher`（后台刷新去重）、`headersFor`（陈旧响应的 Warning/Age 头）、
`mustRevalidate`（金额/权限路径必须回源）。

本模块在一次「大促结束后用户仍按活动价下单近一小时、差价损失二十多万」的事故后，
补齐了**价格降级闭环**，代码集中在：

- `src/price-tier.mjs` —— 按价格变化频率给品类分级，决定哪些品类允许降级、陈旧上限是多少；
- `src/price.mjs` —— 带时间戳的价格缓存、分级降级读取、显式陈旧响应契约、
  客户端「价格待确认」视图状态、实时确认去重、下单闸门与服务端回源计价。

自检：`node --test`（全仓）或 `node --test stale/test/`。
事故验证：`node stale/verify.mjs`（12 条硬断言，写出 `stale/verification-results.json`）。

## 事故链路与修复总览

旧链路有四个断点，题面每一句对应一个修复：

| 事故中的问题 | 修复 | 位置 |
|---|---|---|
| 降级返回上次缓存值，缓存没有过期标记 | 每条缓存写入 `cachedAt`，年龄 = `now - cachedAt` | `createPriceCache` |
| 降级不显式，客户端拿到的和实时一模一样 | 降级响应体必带 `priceState:'stale'`、`degraded:true`、`ageMs/ageSeconds/asOf/cachedAt/staleness`，并附 `Warning`/`Age` 头 | `createPriceReader` / `staleResponse` |
| 标记只在服务端响应头，客户端没判断，旧值被渲染成可购买 | 响应体契约 + `toPriceViewModel`：非 fresh 一律 `价格待确认`、`purchasable:false`，旧价只进 `referencePrice` | `toPriceViewModel` / `PRICE_UI_COPY` |
| 待确认仍可直接下单 | 客户端 `assertPriceConfirmed` 闸门 + `createPriceConfirmer` 只接受回源 fresh；服务端 `createOrderGateway` 下单永远实时回源计价，故障即拒单 | `createPriceConfirmer` / `createOrderGateway` |
| 降级 applied to 所有商品，秒杀用一小时前的价全部算错 | 按价格变化频率品类分级：`flash`（≤10 分钟调价）禁止降级；其余档有 `maxStaleMs = T/2` 上限 | `price-tier.mjs` |

两层防线的分工：

- **读取/展示层可以分级降级**——目标是价格服务故障时站点仍可浏览（取舍见下），
  但降级内容必须显式陈旧、客户端必须进入「价格待确认」；
- **交易层绝不降级**——下单时服务端实时回源计价，价格服务不可用就拒单。
  客户端闸门是体验，服务端回源是资金正确性的最终保证（绕过客户端也拦得住）。

## 品类分级（级别由价格变化频率定出）

用相邻两次调价的典型间隔 `T = changeIntervalMs`（线上从价格历史实测，也可按品类配置）分档：

| 档位 | 频率区间 | 典型品类 | `degradeAllowed` | `maxStaleMs` |
|---|---|---|---|---|
| `flash` 秒杀/实时价 | `T ≤ 10 分钟` | 秒杀（实测 3 分钟一变） | **false** | 0（不返回缓存价） |
| `hot` 限时活动/闪购 | `10 分钟 < T ≤ 2 小时` | 限时闪购、大促活动价 | true | `floor(T/2)`（≤1 小时） |
| `daily` 日常调价/常规促销 | `2 小时 < T ≤ 24 小时` | 生鲜、数码家电 | true | `floor(T/2)`（≤12 小时） |
| `stable` 低频常规商品 | `T > 24 小时` | 图书、文具 | true | `floor(T/2)` |

边界值归入更敏感的一档（fail-closed）。裁决唯一入口是 `degradationDecision(tier, ageMs)`：

- `tier.degradeAllowed === false` → `serve:false, reason:'tier_disallows_degradation'`；
- `ageMs > tier.maxStaleMs` → `serve:false, reason:'stale_age_exceeds_tier_max'`；
- 否则 → `serve:true, reason:'bounded_stale'`。

内置品类目录 `CATEGORY_PRICE_POLICIES`（`flash-sale` / `flash-deal` / `campaign` /
`fresh-food` / `digital` / `books`）。未登记品类 `resolveCategoryPolicy` 抛
`UnknownCategoryError`；读取器捕获后按 `unknown_category` 不可用处理（fail-closed）。

频率口径辅助：`frequencySummary(T)` 给 `changesPerHour/changesPerDay`；
`intervalFromChangesPerDay(n)` 与 `classifyByFrequency({ changesPerDay })` 让监控口径
（每天调价次数）直接定档。

## 响应契约

`createPriceReader({ fetchLivePrice, cache, now, catalog, onError })` 的 `getPrice(sku, category)`
返回冻结的判别联合：

```js
// 实时成功（唯一可购买状态）
{ priceState: 'fresh', degraded: false, price: 199, currency: 'CNY',
  ageMs: 0, fetchedAt, asOf, headers: {} }

// 分级允许的降级：旧价 + 完整年龄标记
{ priceState: 'stale', degraded: true, stale: true, price: 99, currency: 'CNY',
  cachedAt, asOf, ageMs: 3540000, ageSeconds: 3540,
  staleness: { ageMs, ageSeconds, cachedAt, asOf },
  tierId: 'hot', maxStaleMs: 3600000, degradeReason: 'bounded_stale',
  headers: { warning: '110 - "Response is stale"', age: '3540' } }

// 不允许降级 / 超龄 / 无缓存 / 未分级：不给价格
{ priceState: 'unavailable', price: null, reason:
  'tier_disallows_degradation' | 'stale_age_exceeds_tier_max' | 'no_cached_value' | 'unknown_category',
  cacheAge: { ageMs, ageSeconds, cachedAt } | null }
```

## 客户端状态机

```js
import { createPriceSystem, toPriceViewModel, assertPriceConfirmed } from './stale/src/price.mjs';

const sys = createPriceSystem({ fetchLivePrice: (sku) => priceService.get(sku) });

const res = await sys.reader.getPrice('camp-1', 'campaign');
const vm = toPriceViewModel(res);
// fresh      -> { uiState:'price_ready', label:null, purchasable:true, currentPrice:199 }
// stale      -> { uiState:'price_pending_confirmation', label:'价格待确认',
//                 purchasable:false, currentPrice:null, referencePrice:99, staleAgeText:'59 分钟' }
// unavailable-> { uiState:'price_pending_confirmation', label:'价格待确认', purchasable:false }

// 界面：vm.purchasable 为 false 时禁用下单按钮，展示 vm.badge（价格待确认）
// 与 vm.hint；stale 时可把 vm.referencePriceText 灰显为「参考价 · 更新于 59 分钟前」。

// 用户点「确认实时价格」：只接受回源 fresh，并发点击合并为一次查询
try {
  const confirmed = await sys.confirmer.confirm('camp-1', 'campaign');
  assertPriceConfirmed(confirmed); // 非 fresh 抛 PriceNotConfirmedError
  // 之后才允许进入下单
} catch (e) {
  if (e.code === 'PRICE_CONFIRMATION_FAILED') { /* 仍显示价格待确认，可重试 */ }
}
```

## 服务端下单（资金硬闸门）

```js
const gw = createOrderGateway({ fetchLivePrice });
// 客户端即使传 clientPrice: 99（旧活动价），服务端也实时回源按 199 计价；
// 漂移记录在 order.priceDrift，成交价永远是 priceSource:'live-revalidation'。
const order = await gw.placeOrder({
  sku: 'camp-1', quantity: 2, category: 'campaign',
  clientPrice: 99, clientPriceState: 'stale',
});
// 价格服务故障时抛 PriceRevalidationError（code PRICE_REVALIDATION_FAILED），不写订单。
```

网关构造时用 `mustRevalidate('/order/create')` 自检下单路径属于必须回源的金额路径。

## 取舍

降级的本质是**可用性与价格正确性**的权衡：

- **降级（有界 + 显式陈旧 + 待确认 + 回源成交）**：价格服务故障时，慢变品类仍可浏览、
  加购、看到带年龄的参考价，站点不至于整体不可用；代价是展示的可能是错价——
  但错价永远不能直接成交。
- **不降级（全量 fail-closed）**：价格服务一挂整个站点的商品价格/下单全部不可用，
  可用性损失最大；秒杀这类分钟级时效品类选择这条，因为旧价的错误是确定性的、
  金额损失直接且巨大。

分级把这个取舍落到品类频率上：变化越快、价格时效越短，越不允许降级；
变化越慢，越能用「显式陈旧 + 确认后成交」换取可用性。

## 原语（保持不变）

`decide(age, { freshMs, staleMs })`、`createRefresher()`、`headersFor(state, ageSeconds)`、
`mustRevalidate(path)` 的既有行为与测试保持兼容；价格闭环在其之上组合，
`price.mjs` 复用 `headersFor` 生成响应头、复用 `mustRevalidate` 守护下单路径。
