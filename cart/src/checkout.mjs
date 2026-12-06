// 下单前最后一步：按商品库当前状态逐件重新校验，结果回写购物车。
//
// 这是整条事故链的权威闸门：详情缓存可能陈旧（6 小时 TTL）、加购快照可能
// 过时（加购后商品被下架），但结算时这里直接查权威商品库，任何一件失效
// 都整单拦截，并产出逐件结论（sku / 原因码 / 中文说明 / 下架时间），
// 由 cart.writeBack 回写，让用户看到是哪一件失效、为什么失效。

export const REASON = Object.freeze({
  OK: 'OK',
  OFF_SHELF: 'OFF_SHELF',
  NOT_FOUND: 'PRODUCT_NOT_FOUND',
});

// 下架原因 -> 用户可读说明（临期食品批次召回是本次事故的原因）
export const OFF_SHELF_REASON_TEXT = Object.freeze({
  near_expiry_recall: '该批次临期食品已下架召回',
  near_expiry: '临期商品已下架',
  quality_issue: '因质量问题已下架',
  safety_recall: '因安全召回已下架',
  manual: '已被运营下架',
  default: '已下架',
});

export function offShelfMessage({ name, offShelfReason }) {
  const tail = OFF_SHELF_REASON_TEXT[offShelfReason] ?? OFF_SHELF_REASON_TEXT.default;
  return `商品「${name}」${tail}，不能结算`;
}

// 校验购物车（或裸行数组）。lookup(sku) 必须返回商品库当前记录：
//   { sku, name, status: 'on_sale' | 'off_shelf', price, offShelfReason?, delistedAt? }
export function validateCart(source, { lookup, now = () => Date.now() } = {}) {
  if (typeof lookup !== 'function') throw new Error('validateCart 需要 lookup(sku) 返回商品当前状态');
  const lines = source && typeof source.lines === 'function' ? source.lines() : Array.from(source ?? []);
  const checkedAt = now();

  const items = lines.map((line) => validateLine(line, lookup, checkedAt));
  const invalidCount = items.filter((v) => !v.ok).length;

  return {
    checkedAt,
    total: items.length,
    validCount: items.length - invalidCount,
    invalidCount,
    allValid: invalidCount === 0,
    items,
  };
}

function validateLine(line, lookup, checkedAt) {
  const sku = line?.sku;
  const fallbackName = line?.name ?? line?.snapshot?.name ?? String(sku ?? '未知商品');

  if (!sku) {
    return {
      sku: null,
      ok: false,
      reason: REASON.NOT_FOUND,
      code: 'ITEM_NO_SKU',
      message: '购物车存在缺少 sku 的条目，不能结算',
      checkedAt,
    };
  }

  // 直接查权威源：不读 line.snapshot.status
  const product = lookup(sku);

  if (!product) {
    return {
      sku,
      ok: false,
      reason: REASON.NOT_FOUND,
      code: 'ITEM_NOT_FOUND',
      message: `商品「${fallbackName}」不存在或已删除，不能结算`,
      checkedAt,
    };
  }

  if (product.status !== 'on_sale') {
    return {
      sku,
      ok: false,
      reason: REASON.OFF_SHELF,
      code: 'ITEM_OFF_SHELF',
      message: offShelfMessage({ name: product.name ?? fallbackName, offShelfReason: product.offShelfReason }),
      // 结构化细节：回写后前端可展示下架时间/批次原因，客服可据此退款赔偿
      detail: {
        status: product.status,
        offShelfReason: product.offShelfReason ?? null,
        delistedAt: product.delistedAt ?? null,
      },
      checkedAt,
    };
  }

  return {
    sku,
    ok: true,
    reason: REASON.OK,
    code: 'ITEM_AVAILABLE',
    message: null,
    // 当前商品数据：下单行以此为准，连价格/名称也不信任加购快照
    current: {
      sku,
      name: product.name ?? fallbackName,
      status: product.status,
      price: product.price ?? null,
    },
    checkedAt,
  };
}

// 业务拒绝（有失效件）时的异常形态，供走异常流程的调用方使用
export class CartCheckoutBlockedError extends Error {
  constructor(report) {
    super(`购物车 ${report.invalidCount} 件商品失效，下单被拦截`);
    this.name = 'CartCheckoutBlockedError';
    this.code = 'CART_HAS_INVALID_ITEMS';
    this.report = report;
  }
}

// 结算闸门：校验 -> 回写 -> 全部有效才下单。
// 业务拦截不抛异常，返回结构化结果 { ok:false, blocked:true, report }；
// 只有参数错误或 createOrder 自身失败才会抛出。
export async function checkout(cart, { lookup, now = () => Date.now(), createOrder = null } = {}) {
  const report = validateCart(cart, { lookup, now });
  cart.writeBack(report); // 结果回写：哪件失效、为什么，都挂在购物车条目上

  if (!report.allValid) {
    return { ok: false, blocked: true, code: 'CART_HAS_INVALID_ITEMS', report, order: null };
  }

  const lines = cart.lines();
  // 订单行取自校验时的当前商品数据 + 用户当前数量意图
  const orderLines = report.items.map((verdict, i) => ({
    sku: verdict.sku,
    name: verdict.current.name,
    price: verdict.current.price,
    qty: lines[i].qty,
  }));

  const at = report.checkedAt;
  let order;
  if (typeof createOrder === 'function') {
    order = await createOrder({ at, lines: orderLines, report });
  } else {
    const totalAmount = orderLines.reduce(
      (sum, line) => sum + (typeof line.price === 'number' ? line.price * line.qty : 0),
      0,
    );
    order = { id: `ORD-${at}`, at, status: 'created', lines: orderLines, totalAmount };
  }

  return { ok: true, blocked: false, code: 'ORDER_CREATED', report, order };
}

// 异常风格入口：被拦截时抛 CartCheckoutBlockedError（携带完整报告）
export async function placeOrder(cart, options) {
  const result = await checkout(cart, options);
  if (!result.ok) throw new CartCheckoutBlockedError(result.report);
  return result.order;
}

// 面向页面/客服的回写投影：只暴露用户需要看到的字段
export function cartValidationView(cart) {
  const view = cart.view();
  const items = view.items.map((i) => ({
    sku: i.sku,
    name: i.name,
    qty: i.qty,
    state: i.state, // unchecked | valid | invalid
    reason: i.validation?.reason ?? null,
    message: i.validation?.message ?? null,
    detail: i.validation?.detail ?? null,
  }));
  return {
    checked: items.every((i) => i.state !== 'unchecked'),
    // 注意：这是"最近一次回写"的结论；权威判定永远以 checkout 当次校验为准
    canCheckout: !items.some((i) => i.state === 'invalid'),
    invalidItems: items.filter((i) => i.state === 'invalid'),
    items,
  };
}

// 跨购物车汇总失效件：事故后退款+赔偿批次清单（按 sku 聚合出现次数与原因）
export function aggregateInvalid(reports) {
  const bySku = new Map();
  for (const report of reports ?? []) {
    for (const verdict of report.items ?? []) {
      if (verdict.ok) continue;
      const cur = bySku.get(verdict.sku) ?? {
        sku: verdict.sku,
        reason: verdict.reason,
        code: verdict.code,
        message: verdict.message,
        occurrences: 0,
      };
      cur.occurrences += 1;
      bySku.set(verdict.sku, cur);
    }
  }
  return [...bySku.values()];
}
