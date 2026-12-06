# 临期食品下架事故：缓存重验证 + 结算前重校验 修复设计

> 事故：一批已下架的临期食品在架期间仍能被下单，卖出 **423 单**（题面"四百多单"），
> 全部需要退款加赔偿。本文记录下架之后发生了什么、两处缺口各自的修复机制、
> 形式化式子、取舍与验证。

## 1. 事故链与修复对应

| # | 题面症状 / 论断 | 根因 | 修复机制 | 代码位置 | 验证 |
|---|---|---|---|---|---|
| 1 | 下架改的是数据库状态，详情页读的是缓存 | 下架流程只 `UPDATE products SET status='off_shelf'`，详情缓存没有任何失效通知；缓存值是下架前的副本 | 不依赖"下架方记得通知缓存"这一脆弱约定，改为**命中前重验证**：每次 `cache.get` 命中条目后、返回值前，先调校验器确认商品状态仍有效 | `revalidate/src/validated-cache.mjs` `createValidatedCache.get` | `revalidate/test/incident.test.mjs` 修复 A；`cart/verify.mjs` 检查 3 |
| 2 | 缓存有效期 6 小时，窗口内详情照常展示、加购照常成功 | 基线 `cache.createCache` 只有 TTL 一个时效机制：`now - at < ttlMs` 就直接返回旧值，TTL=6h | 保留 TTL 作外层硬兜底，时效主判据换成校验器；基线行为原样保留用于对照 | `cache/src/cache.mjs`（未改）；新缓存 `ttlMs` 仅作兜底 | `revalidate/test/incident.test.mjs`「反例基线」；verify 检查 1 |
| 3 | 缓存要能重验证：每次命中之前都要确认一次校验器是否还有效 | —— | `createValidatorRefresher.check(key)` 在每次命中时被调用（`stats.confirmations` 每命中 +1）；校验器结果裁决 `invalid / changed / unknown / ok`，失效即摘条目并回源 | `validated-cache.mjs` `createValidatorRefresher` / `decideValidator` | `validated-cache.test.mjs` 裁决四例、下架即时生效例 |
| 4 | 加了重验证之后下架立即生效；传播延迟 = 校验器刷新间隔，间隔由可接受陈旧窗口定出 | 校验器自身若也每次回源则成本高；可缓存校验器快照，按间隔 `T_refresh` 刷新 | 公式 `D_propagate ≤ T_refresh`，`T_refresh = refreshIntervalForWindow(W) = W`；`intervalMs=0` 为每次实时查（即时生效），`>0` 为有界陈旧模式 | `refreshIntervalForWindow` / `propagationDelayBound` / `validatorSnapshotFresh` | 公式 4 例 + 间隔时钟边界例；verify 检查 4、5 |
| 5 | 还有一处是购物车：加购时没重新校验状态；加购后下架，结算仍按加购时状态算 | 购物车行只保存加购快照 `line.snapshot.status`，旧结算直接信任快照 | 新增结算闸门 `checkout`：下单前最后一步用 `lookup(sku)` **直接查商品库当前状态**，逐件校验，不读快照；全有效才构造订单 | `cart/src/checkout.mjs` `validateCart` / `checkout`；`cart/src/cart.mjs` 行结构 | `cart/test/cart.test.mjs`；`cart/test/incident.test.mjs`；verify 检查 6–10 |
| 6 | 校验结果要回写，让用户看到是哪一件失效、为什么失效 | 旧链路没有逐件结论，前端只能看到笼统的下单失败 | 报告 `report.items[]` 逐件给出 `sku/ok/reason/code/message/detail`；`cart.writeBack(report)` 挂到每条行的 `validation`；`cartValidationView` 输出页面投影；`aggregateInvalid` 输出退款赔偿批次清单 | `cart/src/cart.mjs` `writeBack/view`；`checkout.mjs` `cartValidationView/aggregateInvalid`；原因文案表 `OFF_SHELF_REASON_TEXT`（含 `near_expiry_recall`） | 回写契约单测；423 车每车断言视图含 sku+原因；verify 检查 7、8 |
| 7 | 改完之后拦住了 | 两层闸门独立成立：详情层把展示时效压到 W（或即时），结算层是不依赖缓存的权威裁决 | 端到端 423 车模拟：旧链路 423 单全部成交；新链路 423 车全部 `blocked`、`createOrder` 0 次、聚合清单 1 个批次 423 次 | `cart/test/incident.test.mjs` 第 2 例；`cart/verify.mjs` 检查 2、8 | `node --test` 588/588；`node cart/verify.mjs` 10/10 |
| 8 | 取舍：重验证则准但每次都要查 | 每命中一次校验 = 一次额外查询；间隔刷新用有界陈旧换查询次数 | 两种模式都实现并给出可观测计数：`stats.validator.sourceFetches` vs `confirmations`；间隔取 W 由业务陈旧窗口决定 | `createValidatorRefresher` 计数；测试「取舍可观测」 | `validated-cache.test.mjs` 取舍例（5 次读取：5 次回源 vs 1 次） |
| 9 | 反例：只依赖缓存过期，过期的六个小时就是可下单的窗口 | TTL 是"内容多久可以不看源"，不是"状态多久一定正确"；下架事件不推进 TTL 时钟 | 测试用注入时钟精确复现 6h 窗口（+2h/+5h59m59s 仍在售、+6h 边界才回源），并量化窗口缩小：W=60s 时 `6h / 60s = 360` 倍 | `revalidate/test/incident.test.mjs` 第 1 例；`cart/test/incident.test.mjs` 第 1 例 | 同上 |

## 2. 下架之后到底发生了什么（时间线）

设 `t0` 为下架时刻，详情缓存条目在 `t0` 之前首次加载并盖章 `at = t_load`，
值是当时 `catalog.get(sku)` 的副本（`status: 'on_sale'`）。

```
t_load < t0          用户打开详情 -> cache miss -> loader 读库 -> 缓存副本(on_sale)，TTL=6h
t_add  < t0          用户加购 -> 购物车行 snapshot = { status:'on_sale', price }
t0                   运营下架：catalog.delist() 只改权威库 status=off_shelf + delistedAt
                     （没有 cache.invalidate，没有购物车事件）
t0 .. t_load+6h      详情请求：createCache 判定 now - at < 6h -> 直接返回旧副本
                     => 详情页照常展示、加购照常成功（loader 调用数不增加）
任意时刻              结算：旧逻辑用 line.snapshot.status === 'on_sale' -> 下单成功
t0 .. t0+6h          可下单窗口长度 = 6h；事故窗口内 423 个订单漏出
t_load+6h            TTL 到期，下次详情请求才回源，看到 off_shelf —— 但订单已经成交
```

两个独立缺口：

- **缺口 A（读路径）**：缓存以 TTL 为唯一时效，状态变更不通知缓存 → 展示层陈旧窗口 6h。
- **缺口 B（交易路径）**：购物车/结算信任加购时刻快照 → 即使详情层已修，
  "先加购、后下架、再结算"的商品仍会按旧状态成交。

只修 A 不够：间隔模式下详情层仍允许最长 W 的有界陈旧；且任何缓存/CDN/边缘副本
都可能让展示陈旧。只修 B 也不够：详情页仍会在 6h 内展示可售、诱导加购与客服压力。
所以两层都修，且 **B 是权威闸门**。

## 3. 形式化

### 3.1 缓存重验证

记缓存条目为 `E = { value, at, validator }`，校验器在时刻 `t` 的确认结果为
`V(t) = { valid, version, reason }`，校验器快照最近一次回源时刻为 `f`，
刷新间隔为 `T_refresh`，当前时钟为 `now()`。

命中路径（`createValidatedCache.get`）：

```
if 无 E:                          回源 loader，写入 E（附带校验器结果）
else  (缓存命中):
  V' = validator.check(key)       # 每次命中都确认一次（confirmations += 1）
  decision = decide(E.validator, V')
  invalid  (V'.valid === false)            -> 删除 E，loadFresh(loader, V')
  changed  (version 前进)                    -> loadFresh(loader, V')
  unknown  (V' == null / check 抛错)        -> loadFresh(loader)   # fail toward source
  ok:
    if now() - E.at >= ttlMs:              -> loadFresh(loader)   # TTL 外层兜底
    else: 返回 E.value
```

校验器快照的新鲜条件：

```
fresh(f, now)  ⇔  T_refresh > 0 且 now - f < T_refresh
```

- `T_refresh = 0`：`fresh` 恒假 → 每次 `check` 都调用 `fetch`（模式 A，实时）。
- `T_refresh > 0`：间隔内 `check` 复用快照（本地确认），到点回源（模式 B）。

传播延迟（从权威库状态变更到缓存读取能观察到）的上界：

```
D_propagate ≤ T_refresh
T_refresh   = refreshIntervalForWindow(W) = floor(W)     # W = 业务可接受陈旧窗口
```

本事故场景取 `W = 60_000ms`（临期食品下架属于安全/合规敏感变更，陈旧窗口取 1 分钟）：

```
基线（只靠 TTL）:  D ≤ TTL = 21_600_000ms = 6h
修复 B:           D ≤ T_refresh = W = 60_000ms          （窗口缩小 360 倍）
修复 A:           D ≤ 一次校验查询的往返时间（下一次命中即生效，测试中时钟不推进也能发现）
```

注意边界语义：间隔内（`now - f < T_refresh`）缓存仍可能返回旧值，这是**被 W 显式
接受的有界陈旧**，测试 `间隔模式：最坏传播延迟恰好等于刷新间隔` 与 verify 检查 5
固定了 `W-1` 仍服务旧值、`W` 当次刷新发现下架的行为，避免实现偷偷变成"永远新鲜"
或"无限陈旧"。

### 3.2 结算前重校验与回写

购物车行 `L = { sku, name, qty, addedAt, snapshot, validation }`。
结算报告：

```
Report(cart) = { checkedAt, total, validCount, invalidCount, allValid,
                 items: [ Verdict(L_i, lookup) ] }

Verdict(L, lookup):
  P = lookup(L.sku)                       # 直接查权威商品库；不读 L.snapshot
  P == null                       -> { ok:false, reason:'PRODUCT_NOT_FOUND',
                                       message:`商品「${name}」不存在或已删除` }
  P.status != 'on_sale'           -> { ok:false, reason:'OFF_SHELF', code:'ITEM_OFF_SHELF',
                                       message: offShelfMessage(P),
                                       detail:{ status, offShelfReason, delistedAt } }
  otherwise                       -> { ok:true, reason:'OK', current:{ name, price, status } }
```

闸门：

```
checkout(cart, { lookup, createOrder }):
  report = validateCart(cart, { lookup })
  cart.writeBack(report)                    # 结果回写每一行 L.validation = Verdict
  if !report.allValid: return { ok:false, blocked:true, report, order:null }
  orderLines = report.items.map((v,i) => ({ sku:v.sku, name:v.current.name,
                                            price:v.current.price, qty:cart.lines()[i].qty }))
  order = createOrder ? await createOrder({ lines: orderLines }) : defaultOrder(...)
  return { ok:true, order, report }
```

不变量：

1. **结算裁决只依赖 `lookup` 的当前结果**；`snapshot` 仅用于加购展示。
   测试故意让快照价格为旧值 9.9、库内当前价 39.9，断言订单行取 39.9。
2. **任一失效件整单拦截**，不做"静默删掉失效件继续下单"——用户必须明确看到原因并改单。
3. **回写先于拦截返回**：即使 `checkout` 返回结构化拒绝，`cart.view()` /
   `cartValidationView(cart)` 已能带出逐件 `state/reason/message`。
4. `placeOrder` 提供异常风格入口，抛 `CartCheckoutBlockedError`（携带 report），
   适配不同 Web 框架的错误处理。

## 4. 为什么是两层而不是一层

- **只做缓存失效通知**（下架时调 `cache.invalidate`）：要求所有下架入口、所有缓存
  （进程内、Redis、CDN、浏览器）都可靠接到通知；事故恰恰是这条通知不存在。
  重验证把"状态是否变了"的判定放到读路径，不依赖写路径的完整性；
  `invalidate` 仍保留为主动加速路径，但不是唯一防线。
- **只做结算校验**：交易能拦住，但详情页 6h 内继续展示可售商品、加购继续成功，
  产生大量无效购物车与客服/体验成本，且其他直接读详情的场景（分享、导购）无保护。
- **两层 + 公式化窗口**：展示层用重验证把陈旧压到 W（或实时），交易层用不可绕过的
  当次查库兜底；即使缓存校验器自身处于间隔陈旧、甚至基线缓存被继续使用，
  结算闸门依然拦截（`incident.test.mjs`「纵深防御」：3h 陈旧基线缓存加购 → 结算拦截）。

## 5. 取舍

- **准确性 vs 查询成本**：模式 A 每次命中一次校验查询，最准；模式 B 把校验器
  快照按 W 刷新，校验查询数从 `命中数` 降到 `命中数 / T_refresh` 量级
  （测试中 5 次读取：A=5 次源查询，B=1 次）。业务按"可接受陈旧窗口"选 W：
  安全/合规敏感（临期食品下架召回）取小 W（如 60s），普通内容可取更大。
- **可用性 vs fail-closed**：校验器/商品库查询异常时，缓存路径选择回源 loader
  而不是继续服务旧值；结算路径的 `lookup` 异常直接抛出（由框架转 5xx），
  不在状态未知时放行下单。
- **展示 vs 拦截体验**：失效件保留在购物车并打标回写，而不是静默移除；
  用户看到具体商品与原因（含"临期批次下架召回"文案），可自行改单；
  运营侧 `aggregateInvalid` 得到按 sku 聚合的退款赔偿清单（423 车 → 同批次 423 次）。

## 6. 验证

- `npm test`（仓库根 `node --test`）：**588 通过 / 0 失败**
  （基线 546 一字未改；新增 42：`revalidate/test/validated-cache.test.mjs` 20、
  `revalidate/test/incident.test.mjs` 3、`cart/test/cart.test.mjs` 15、
  `cart/test/incident.test.mjs` 4）。
- `node cart/verify.mjs`：**10/10 硬断言通过，退出码 0**，
  结构化结果写入 `cart/verification-results.json`（含 423 单反例与 423 车拦截指标）。
- 关键回归用例：
  - 基线 6h 窗口精确复现（注入时钟，边界 `now - at < ttl`）；
  - 423 车端到端：旧快照结算 423 单 vs 新闸门 0 单；
  - 间隔公式边界（`W-1` 陈旧、`W` 刷新）与计数取舍；
  - 回写投影与聚合清单；
  - 混合车逐件裁决、健康车当前价下单、异常入口错误类型。

## 7. 文件清单

| 文件 | 说明 |
|---|---|
| `revalidate/src/validated-cache.mjs` | 新增：窗口/间隔公式、校验器刷新器、带重验证缓存、裁决规则 |
| `revalidate/src/revalidate.mjs` | 追加新能力 re-export；HTTP 条件校验原导出不变 |
| `revalidate/test/validated-cache.test.mjs` | 新增：20 个单元/边界/计数用例 |
| `revalidate/test/incident.test.mjs` | 新增：6h 反例 vs 两种重验证模式的事故对照 |
| `revalidate/README.md` | 更新：两类重验证语义与用法 |
| `cart/src/catalog.mjs` | 新增：权威商品库（delist/relist，返回副本） |
| `cart/src/cart.mjs` | 新增：购物车、快照行、`writeBack`、视图投影 |
| `cart/src/checkout.mjs` | 新增：逐件校验、结算闸门、回写投影、跨车聚合、拦截错误 |
| `cart/test/cart.test.mjs` | 新增：15 个单元用例 |
| `cart/test/incident.test.mjs` | 新增：423 单端到端事故复现与双层防线 |
| `cart/verify.mjs` | 新增：10 条硬断言验证脚本 |
| `cart/verification-results.json` | verify 产物 |
| `cart/README.md` / `cart/INCIDENT-FIX-DESIGN.md` | 新增：使用文档与本设计 |
