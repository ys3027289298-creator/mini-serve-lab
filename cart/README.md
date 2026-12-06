# cart

购物车与下单前校验：加购快照只是草稿，**下单前最后一步按商品库当前状态逐件重校验**，
结果回写购物车，让用户看到是哪一件失效、为什么失效。

本模块伴随「临期食品下架后仍被下单 423 单」事故的修复而新增，与
[`../revalidate/`](../revalidate/README.md) 的缓存重验证配套：
详情缓存层在每次命中前确认校验器（传播延迟 ≤ 校验器刷新间隔 = 可接受陈旧窗口），
结算层则是不依赖任何缓存的权威闸门。

- `node --test`（仓库根 `npm test`）跑全部自检：本模块 19 个用例
  （`test/cart.test.mjs` 15 + `test/incident.test.mjs` 4）。
- `node cart/verify.mjs` 跑事故链 10 条硬断言，结果写入 `cart/verification-results.json`。
- 设计推导与公式见 [`INCIDENT-FIX-DESIGN.md`](./INCIDENT-FIX-DESIGN.md)。

## 快速使用

```js
import { createProductCatalog } from './src/catalog.mjs';
import { createCart } from './src/cart.mjs';
import { checkout, cartValidationView } from './src/checkout.mjs';

// 权威商品库：下架只改这里的 status
const catalog = createProductCatalog([
  { sku: 'food-1', name: '临期酸奶', status: 'on_sale', price: 12.9 },
]);
catalog.delist('food-1', { reason: 'near_expiry_recall', at: Date.now() });

// 用户在事故窗口里加购（加购时商品还在售，快照是 on_sale）
const cart = createCart();
cart.add({ sku: 'food-1', name: '临期酸奶', price: 12.9, status: 'on_sale', qty: 2 });

// 下单前最后一步：lookup 必须直接查商品库，不能用 line.snapshot
const result = await checkout(cart, {
  lookup: (sku) => catalog.get(sku),
  // createOrder: async (order) => orders.create(order), // 可选；注入后全部有效才调用
});

result.ok;        // false —— 整单拦截
result.blocked;   // true
result.order;     // null，不会创建订单
result.report.items[0];
// { sku: 'food-1', ok: false, reason: 'OFF_SHELF', code: 'ITEM_OFF_SHELF',
//   message: '商品「临期酸奶」该批次临期食品已下架召回，不能结算',
//   detail: { status: 'off_shelf', offShelfReason: 'near_expiry_recall', delistedAt: ... },
//   checkedAt: ... }

// 回写后给前端的视图：每件商品带 state（unchecked|valid|invalid）与原因文案
cartValidationView(cart).invalidItems; // -> 上面那一件
```

全部商品在售时 `checkout` 返回 `{ ok: true, order }`，订单行的名称/价格取自
校验时的当前商品记录（连价格也不信任加购快照），数量取购物车当前意图。

## 导出

### `src/catalog.mjs`

- `PRODUCT_STATUS`：`{ ON_SALE: 'on_sale', OFF_SHELF: 'off_shelf' }`。
- `createProductCatalog(seed, { now })`：内存权威商品库
  - `get(sku)` 返回浅拷贝（调用方改不到库内记录）；
  - `delist(sku, { reason, at })` 下架并记录 `offShelfReason/delistedAt`；
  - `relist(sku, { at })`、`put(product)`、`all()`、`size()`。

### `src/cart.mjs`

- `createCart({ now })`：`add(input)`（同 sku 合并数量，数量必须正整数）、
  `remove(sku)`、`clear()`、`lines()`（原始行，含 `snapshot` 与 `validation`）、
  `getLine(sku)`、`writeBack(report)`（逐件回写校验结论）、`view()`（投影，
  每行带 `state: unchecked|valid|invalid` 与 `blocked`）、`size()`。
- `normalizeQty(qty)`。

### `src/checkout.mjs`

- `REASON`：`OK / OFF_SHELF / PRODUCT_NOT_FOUND`。
- `OFF_SHELF_REASON_TEXT`、`offShelfMessage({ name, offShelfReason })`：
  下架原因码到用户文案的映射（含 `near_expiry_recall` 临期批次召回）。
- `validateCart(source, { lookup, now })`：接受 cart 实例或裸行数组，
  返回 `{ checkedAt, total, validCount, invalidCount, allValid, items }`；
  每个 verdict 含 `sku/ok/reason/code/message`，失效件带 `detail`，有效件带 `current`。
- `checkout(cart, { lookup, now, createOrder })`：校验 → `writeBack` →
  全有效才下单；业务拦截返回结构化 `{ ok:false, blocked:true, report, order:null }`，
  不抛异常。
- `placeOrder(cart, options)`：异常风格入口，拦截时抛 `CartCheckoutBlockedError`
  （`.code = 'CART_HAS_INVALID_ITEMS'`，`.report` 携带逐件结论）。
- `cartValidationView(cart)`：面向页面/客服的回写投影。
- `aggregateInvalid(reports)`：跨购物车按 sku 聚合失效件与出现次数，
  用于退款+赔偿批次清单（事故中 423 车 → 同一批次 423 次）。

## 防线分层

1. **详情缓存重验证**（`revalidate/src/validated-cache.mjs`）：每次命中前确认
   校验器；校验器刷新间隔 `T_refresh` 由可接受陈旧窗口 `W` 定出（`T_refresh = W`），
   传播延迟 `D ≤ T_refresh`；`T_refresh = 0` 时每次命中实时查校验器，下架即时生效。
2. **加购**：记录快照仅作展示；加购时是否实时校验是体验优化，不是安全边界。
3. **结算闸门（本模块，权威）**：下单前最后一步直接查商品库当前状态，
   不依赖缓存、不信任加购快照；结果回写，逐件告知失效原因。

反例：只依赖缓存 TTL 过期时，可下单窗口 = TTL = 6 小时；本仓库
`revalidate/test/incident.test.mjs` 与 `cart/test/incident.test.mjs`
用注入时钟把这 6 小时窗口和 423 单漏出完整复现。
