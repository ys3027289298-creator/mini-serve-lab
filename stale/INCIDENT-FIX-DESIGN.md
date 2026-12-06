# 大促后活动价仍可下单事故：价格降级闭环修复设计

## 1. 事故链与修复对应

事故现象：大促结束后近一小时内，仍有用户按活动价下单，差价损失二十多万。

排查链路与题面给出的每一个结论，在本设计中都有对应的机制、代码位置与验证：

| # | 题面结论 / 要求 | 机制（式子） | 代码 | 验证 |
|---|---|---|---|---|
| 1 | 价格服务不可用时存在一层降级，返回上次缓存值；缓存没有过期标记 | 缓存条目强制带 `cachedAt`；年龄 `age = now - cachedAt` | `createPriceCache` | `price-flow.test.mjs`「缓存条目必须带 cachedAt」；`verify.mjs` 检查 0 |
| 2 | 降级要显式，降级响应必须带上它有多旧 | 降级响应体必带 `ageMs/ageSeconds/asOf/cachedAt/staleness`，且 `ageSeconds = floor(ageMs/1000)`；同时写 `Warning: 110` 与 `Age` 头 | `staleResponse` / `headersFor` | 「降级响应显式带上它有多旧」；verify 检查 2 |
| 3 | 带上之后客户端能判断，但客户端没有判断，旧值仍渲染成可购买 | 陈旧状态放进**响应体契约**（`priceState`），不只靠响应头；视图模型把非 fresh 映射为 `purchasable:false` | `toPriceViewModel` / `PRICE_UI_COPY` | `price-client-order.test.mjs` stale/unavailable 视图用例；verify 检查 3、4 |
| 4 | 降级内容要客户端也能识别，不能只靠服务端打标记；要有明确陈旧状态，界面显示「价格待确认」 | 导出常量 `PENDING_CONFIRMATION_LABEL = '价格待确认'`；stale 与 unavailable 两个服务端状态在客户端统一为 `uiState:'price_pending_confirmation'`，旧价降级为 `referencePrice`（灰显参考），`currentPrice=null` | `PRICE_UI_COPY`、`toPriceViewModel` | 视图文案断言 `vm.label === '价格待确认'` |
| 5 | 待确认时不能直接下单，要走一次实时查询 | 客户端闸门 `assertPriceConfirmed`；`createPriceConfirmer.confirm` 只接受 `priceState:'fresh'`，否则抛 `PriceConfirmationError`；同 key 并发合并为一次回源 | `assertPriceConfirmed` / `createPriceConfirmer` | 确认闭环、并发去重用例；verify 检查 6 |
| 6 | 改完能拦住（客户端侧） | 非 fresh 视图 `canPlaceOrder=false`，闸门抛 `PRICE_NOT_CONFIRMED` | 同上 | 闸门用例；事故回放 120 次客户端拦截 |
| 7 | 还有降级范围问题：降级应用到了所有商品，包括正在秒杀的；秒杀价时效只有几分钟，一小时前的值全部算错 | 按价格变化频率分级：`T≤10min` 的 `flash` 档 `degradeAllowed:false`，故障时不返回任何缓存价；裁决函数 `degradationDecision` 是唯一入口 | `price-tier.mjs` | 分级边界、flash 任何年龄拒绝用例；verify 检查 1、4 |
| 8 | 降级要按品类分级，时效敏感品类不允许降级；级别由价格变化频率定出 | 频率分档表（见 §2），`classifyPriceTier(T)`；品类目录按 `changeIntervalMs` 登记，未登记 fail-closed | `classifyPriceTier` / `CATEGORY_PRICE_POLICIES` / `resolveCategoryPolicy` | `price-tier.test.mjs` 全边界 |
| 9 | 改完秒杀不会用到旧价 | flash 读取结果 `priceState:'unavailable'`、`price:null`；服务端下单层永不读缓存 | reader + gateway | 「秒杀品类不允许降级」「服务端故障零订单」；回放中 flash 60 轮 0 错价 |
| 10 | 取舍：降级则可用但可能给错价；反例是不降级，价格服务一挂整个站点不可用 | 两层架构：展示层按档有界降级（显式陈旧），交易层只认真时回源；慢变品类换可用性，敏感品类保正确性 | 本文件 §5、README「取舍」 | 回放对照：旧链路 120 单错价 vs 新链路 0 单 |

## 2. 分级的形式化

设品类价格的典型调价间隔为 `T`（毫秒，线上取价格历史相邻调价间隔的均值，
也可用「每天调价次数」`f` 换算：`T = 86_400_000 / f`）。

分档（边界归入更敏感档）：

```
T ≤ 10min                 -> flash   degradeAllowed=false, maxStale=0
10min < T ≤ 2h            -> hot     degradeAllowed=true,  maxStale = floor(T/2)
2h < T ≤ 24h              -> daily   degradeAllowed=true,  maxStale = floor(T/2)
T > 24h                   -> stable degradeAllowed=true,  maxStale = floor(T/2)
```

降级裁决：

```
age = max(0, now - cache.cachedAt)

if tier.degradeAllowed == false:        serve = false, reason = tier_disallows_degradation
else if age > tier.maxStaleMs:          serve = false, reason = stale_age_exceeds_tier_max
else:                                   serve = true,  reason = bounded_stale
```

`maxStale = T/2` 的口径：缓存年龄超过半个典型调价周期后，它跨越至少一次调价的
概率不可忽视，此时即使允许展示，也只能以「显式陈旧参考价」存在，且不得成交。
该比例与上限可按品类显式覆盖，但裁决始终经过同一函数，避免各处自行解释。

事故数值的落点：

- 秒杀品类 `flash-sale`：`T=3min` → flash 档。缓存 1 小时（`age=60min`）→
  `tier_disallows_degradation`，响应不含价格。
- 大促活动品类 `campaign`：`T=2h` → hot 档，`maxStale=1h`。故障近一小时
  （回放取 58m47s–60m）→ `bounded_stale`，返回 99 与 `ageSeconds≈3527~3600`，
  但客户端视图为「价格待确认」、不可购买；超过 1h 即 `stale_age_exceeds_tier_max`。

## 3. 响应契约与客户端状态机

服务端读取结果是判别联合，`priceState` 是客户端唯一需要切换的字段：

```
fresh       -> 实时回源成功；purchasable；price 为可成交价
stale       -> 分级允许的缓存降级；带完整 staleness；price 仅为参考价
unavailable -> 禁止降级/超龄/无缓存/未分级；price=null
```

客户端 `toPriceViewModel` 的不变量：

```
vm.purchasable === (response.priceState === 'fresh')
vm.currentPrice === fresh ? response.price : null
vm.referencePrice === stale ? response.price : null
vm.label === fresh ? null : '价格待确认'
```

因此即使未来有人只改了响应头、漏了响应体标记，视图也不会放行；反过来，
响应体状态是契约的一部分，不依赖客户端实现 HTTP 缓存语义。

确认动作 `confirm(sku, category)` 的语义是**一次实时查询**：内部先走
`getPrice`（live-first，成功会刷新缓存），只有结果为 fresh 才返回视图；
stale/unavailable 转成 `PriceConfirmationError`，UI 保持拦截并可重试。
在途请求按 `category:sku` 去重，三个并发点击只产生一次下游调用。

## 4. 交易层：为什么服务端必须再回源一次

客户端闸门可以被绕过（直接调下单 API、旧版本客户端、爬虫）。事故的资金损失
发生在订单按旧价成立，因此下单网关 `createOrderGateway.placeOrder` 的规则是：

```
order.unitPrice = roundMoney(fetchLivePrice(sku).price)   // 绝不读缓存
order.totalAmount = roundMoney(unitPrice * quantity)
order.priceSource = 'live-revalidation'
若 fetchLivePrice 抛错 -> throw PriceRevalidationError，不 push 任何订单
```

客户端传来的 `clientPrice` 只用于计算 `priceDrift`（如 99 vs 199，delta=100）
作为证据，永远不参与计价。网关构造时用既有 `mustRevalidate('/order/create')`
自检路径属于金额回源规则。这样在价格服务整体不可用的窗口内，**所有品类**
（包括允许展示降级的慢变品类）都不可能按缓存价成交；服务恢复后第一单即按实时价。

这与展示层的分级降级不矛盾：分级决定「故障时还能展示什么」，交易层决定
「什么价格能成交」。

## 5. 取舍

- **选择分级降级而非全量降级**：全量降级在秒杀上是确定性错价（分钟级时效 vs
  小时级缓存）；全量不降级则价格服务故障 = 价格页与下单整体不可用，
  慢变品类（图书、家电）本可安全展示带标记的旧价。
- **选择「陈旧可展示但不可成交」**：保留可用性与信息（用户看到参考价和年龄，
  知道在等什么），同时把资金正确性收敛到「确认回源 + 下单回源」两个硬点。
- **代价**：故障窗口内下单全部失败（直到价格服务恢复）；运营需要为每个品类
  维护调价频率分级，未登记品类 fail-closed。这是显式的、可审计的策略成本，
  优于把正确性寄托在客户端自觉上。

## 6. 验证

- 单元/集成自检：`node --test` 全仓 **595** 条通过（基线 546 + 本修复 49；`stale/test/` 共 60 条），
  覆盖分级边界、响应契约、视图状态、确认去重、闸门、服务端计价与拒单，以及畸形价格强转 0 元、
  慢失败时钟边界、原型链品类键、垃圾 clientPrice 等对抗性边界。
- 事故验证：`node stale/verify.mjs`，12 项硬断言全过并写出
  `stale/verification-results.json`。其中 60 分钟事故窗口回放（每分钟、
  每品类一批，共 120 次浏览/下单尝试）：
  - 新链路：客户端拦截 120 次、服务端回源拒单 120 次、故障窗口错价订单 0；
    恢复后两单分别按 199 / 29.9 成交；
  - 旧降级对照（裸缓存值直接下单）：120 单全部按旧价成交，按恢复后价差估算
    可避免差价 6600 元（同比例放大到真实流量即题面的二十多万损失量级）。
