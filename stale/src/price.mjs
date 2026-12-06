
// 价格降级闭环：显式陈旧标记 + 客户端可识别的待确认状态 + 下单前实时回源 + 服务端计价兜底。
//
// 分层（这是本修复的主干，也是题面取舍的落点）：
//   读取/展示层  createPriceReader  —— 价格服务故障时按品类分级决定能否返回缓存，
//                                    凡是降级响应都带 age/asOf/stale 等显式陈旧字段；
//   客户端契约   toPriceViewModel    —— 把响应翻译成界面状态：非 fresh 一律是
//                                    「价格待确认」，不可购买，必须先实时确认；
//   确认动作     createPriceConfirmer —— 「确认实时价格」只接受回源成功的 fresh 结果，
//                                    并发点击合并成一次实时查询；
//   交易层       createOrderGateway  —— 下单永远由服务端实时回源计价，绝不使用缓存价；
//                                    价格服务不可用就拒单，从根上保证旧价不可能成交。
//
// 旧实现的问题在这条链路上每一处都缺了一环：缓存值没有 cachedAt；降级响应和实时响应
// 长得一模一样（标记只在响应头里、客户端不看）；客户端把旧值渲染成可购买；下单也不回源。

import { headersFor, mustRevalidate } from './stale.mjs';
import {
  resolveCategoryPolicy,
  degradationDecision,
  UnknownCategoryError,
} from './price-tier.mjs';

// 分级策略 API 同时从价格主模块转出，调用方只需一个入口：
// import { createPriceSystem, classifyPriceTier } from './src/price.mjs'
export * from './price-tier.mjs';

export const DEFAULT_CURRENCY = 'CNY';
export const PENDING_CONFIRMATION_LABEL = '价格待确认';
export const PRICE_UNAVAILABLE_LABEL = '价格暂不可用';

// 下单路径属于金额路径：复用 stale 模块的 mustRevalidate 规则（/order、/pay 等），必须回源。
export const ORDER_PRICE_PATH = '/order/create';

export class PriceError extends Error {
  constructor(message, { code = 'PRICE_ERROR', cause } = {}) {
    super(message, { cause });
    this.name = 'PriceError';
    this.code = code;
  }
}

// 客户端在「价格待确认」时点了确认，但实时查询仍未拿到 fresh 价格。
export class PriceConfirmationError extends PriceError {
  constructor(message, { response, cause } = {}) {
    super(message, { code: 'PRICE_CONFIRMATION_FAILED', cause });
    this.name = 'PriceConfirmationError';
    this.response = response ?? null;
  }
}

// 下单闸门：视图不是 fresh 已确认状态时拒绝下单（客户端侧拦截，改善体验）。
export class PriceNotConfirmedError extends PriceError {
  constructor(message = `${PENDING_CONFIRMATION_LABEL}：实时价格尚未确认，不能直接下单`, { viewModel } = {}) {
    super(message, { code: 'PRICE_NOT_CONFIRMED' });
    this.name = 'PriceNotConfirmedError';
    this.viewModel = viewModel ?? null;
  }
}

// 服务端下单计价时实时价格服务不可用：金额路径不允许降级，拒单。
export class PriceRevalidationError extends PriceError {
  constructor(message, { sku, cause } = {}) {
    super(message, { code: 'PRICE_REVALIDATION_FAILED', cause });
    this.name = 'PriceRevalidationError';
    this.sku = sku ?? null;
  }
}

export class InvalidPriceError extends PriceError {
  constructor(message, { sku, value } = {}) {
    super(message, { code: 'INVALID_PRICE' });
    this.name = 'InvalidPriceError';
    this.sku = sku ?? null;
    this.value = value ?? null;
  }
}

// 金额统一到分，避免 99.99 * 3 这类浮点尾数进入订单。
export function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new InvalidPriceError(`非法金额：${String(value)}`);
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// 界面价格文本：¥99.00。不依赖 Intl/locale，两端渲染一致。
export function formatPrice(value, currency = DEFAULT_CURRENCY) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  const symbol = currency === 'CNY' ? '¥' : `${currency} `;
  return `${symbol}${roundMoney(n).toFixed(2)}`;
}

// 严格解析价格：只接受有限 number（含合法的 0 元）或非空数字字符串，
// 返回四舍五入到分的非负金额；任何无法安全表示为金额的值一律返回 null。
// 不能用 Number(x) 直接转——Number(null)/Number('')/Number(false)/Number([]) 都是 0，
// 畸形价格服务响应会被误判成 0 元实时价（资金 fail-open）；
// 天文数字（如 MAX_VALUE）取整后可能是 Infinity，也要在这里拦住。
function parsePrice(value) {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    n = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n < 0) return null;
  const rounded = roundMoney(n);
  return Number.isFinite(rounded) && rounded >= 0 ? rounded : null;
}

function validateLivePrice(price, sku) {
  const parsed = parsePrice(price);
  if (parsed === null) {
    throw new InvalidPriceError(`实时价格非法：sku=${String(sku)} price=${JSON.stringify(price)}`, { sku, value: price });
  }
  return parsed;
}

function isoAt(nowMs) {
  return new Date(nowMs).toISOString();
}

// 带时间戳的价格缓存。关键修复：每个缓存值都必须记录 cachedAt，
// 「有多旧」由 cachedAt 与当前时钟相减得到，而不是一个没有过期标记的裸值。
export function createPriceCache({ now = () => Date.now() } = {}) {
  const entries = new Map();
  return {
    set(sku, price, { currency = DEFAULT_CURRENCY, at = now() } = {}) {
      const entry = Object.freeze({
        sku: String(sku),
        price: roundMoney(price),
        currency: currency || DEFAULT_CURRENCY,
        cachedAt: Number(at),
      });
      entries.set(String(sku), entry);
      return entry;
    },
    get(sku) {
      return entries.get(String(sku)) ?? null;
    },
    has(sku) {
      return entries.has(String(sku));
    },
    ageMs(sku, at = now()) {
      const entry = entries.get(String(sku));
      return entry ? Math.max(0, Number(at) - entry.cachedAt) : null;
    },
    delete(sku) {
      return entries.delete(String(sku));
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

function freshResponse({ sku, category, policy, price, currency, at }) {
  return Object.freeze({
    priceState: 'fresh',
    status: 'fresh', // 与 priceState 同义的 HTTP 友好别名
    degraded: false,
    stale: false,
    sku: String(sku),
    category: policy?.category ?? (category ?? null),
    tierId: policy?.id ?? null,
    tierLabel: policy?.label ?? null,
    price,
    currency,
    fetchedAt: isoAt(at),
    asOf: isoAt(at),
    cachedAt: isoAt(at),
    ageMs: 0,
    ageSeconds: 0,
    staleness: null,
    headers: {},
  });
}

function staleResponse({ sku, category, policy, entry, ageMs, decision, at }) {
  const ageSeconds = Math.floor(ageMs / 1000);
  // 复用 stale 模块的响应头约定：Warning 110 + Age（秒）。
  // 注意：头只是给基础设施/调试用的第二通道，客户端契约以响应体里的显式状态为准。
  const headers = headersFor('stale', ageSeconds);
  return Object.freeze({
    priceState: 'stale',
    status: 'stale',
    degraded: true,
    stale: true,
    sku: String(sku),
    category: policy?.category ?? (category ?? null),
    tierId: policy.id,
    tierLabel: policy.label,
    // 旧值仍然随响应返回（降级的意义是「可用」），但它被显式标记为陈旧，
    // 客户端只能把它当参考价，不能当作可购买价格。
    price: entry.price,
    currency: entry.currency,
    cachedAt: isoAt(entry.cachedAt),
    asOf: isoAt(at),
    ageMs,
    ageSeconds,
    staleness: Object.freeze({
      ageMs,
      ageSeconds,
      cachedAt: isoAt(entry.cachedAt),
      asOf: isoAt(at),
    }),
    maxStaleMs: policy.maxStaleMs,
    degradeReason: decision.reason,
    headers,
  });
}

function unavailableResponse({ sku, category, policy, reason, entry = null, ageMs = null, detail = null }) {
  return Object.freeze({
    priceState: 'unavailable',
    status: 'unavailable',
    degraded: false,
    stale: false,
    sku: String(sku),
    category: policy?.category ?? (category ?? null),
    tierId: policy?.id ?? null,
    tierLabel: policy?.label ?? null,
    // fail-closed：不给出任何可成交价格。
    price: null,
    currency: null,
    cachedAt: entry ? isoAt(entry.cachedAt) : null,
    asOf: null,
    ageMs: entry ? ageMs : null,
    ageSeconds: entry && ageMs != null ? Math.floor(ageMs / 1000) : null,
    cacheAge: entry ? Object.freeze({ ageMs, ageSeconds: Math.floor(ageMs / 1000), cachedAt: isoAt(entry.cachedAt) }) : null,
    reason,
    detail,
    headers: {},
  });
}

// 价格读取器：先实时回源；失败时走分级降级。
// fetchLivePrice(sku) -> { price, currency? } 或抛错（模拟价格服务不可用）。
export function createPriceReader({ fetchLivePrice, cache = createPriceCache(), now = () => Date.now(), catalog, onError } = {}) {
  if (typeof fetchLivePrice !== 'function') {
    throw new TypeError('createPriceReader 需要注入 fetchLivePrice(sku)');
  }

  async function getPrice(sku, category) {
    let policy = null;
    try {
      policy = resolveCategoryPolicy(category, catalog ? { catalog } : {});
    } catch (err) {
      if (err instanceof UnknownCategoryError) {
        onError?.({ stage: 'category-policy', sku, category, error: err });
        // 品类未分级：按最保守处理，不降级、不给价。
        return unavailableResponse({ sku, category, reason: 'unknown_category', detail: err.message });
      }
      throw err;
    }

    // 第一优先：实时价格。成功就以「成功时刻」的时钟刷新缓存并返回 fresh——
    // 这是唯一可购买的状态。
    try {
      const live = await fetchLivePrice(String(sku));
      const price = validateLivePrice(live?.price ?? live, sku);
      const currency = live?.currency ?? DEFAULT_CURRENCY;
      const at = now();
      cache.set(sku, price, { currency, at });
      return freshResponse({ sku, category, policy, price, currency, at });
    } catch (liveError) {
      onError?.({ stage: 'live-price', sku, category, error: liveError });
    }

    // 价格服务不可用：查带时间戳的缓存。年龄必须在「失败返回之后」取当前时钟计算，
    // 不能用发起调用前的快照——否则一次慢失败会让 age 偏小、边界裁决被绕过。
    const at = now();
    const entry = cache.get(sku);
    if (!entry) {
      return unavailableResponse({ sku, category: policy.category, policy, reason: 'no_cached_value' });
    }
    const ageMs = Math.max(0, at - entry.cachedAt);
    const decision = degradationDecision(policy, ageMs);
    if (decision.serve) {
      return staleResponse({ sku, category: policy.category, policy, entry, ageMs, decision, at });
    }
    return unavailableResponse({
      sku,
      category: policy.category,
      policy,
      entry,
      ageMs,
      reason: decision.reason, // tier_disallows_degradation | stale_age_exceeds_tier_max
    });
  }

  return { getPrice, cache };
}

// 客户端界面文案契约：状态 key 是机器可读的，label 是界面直接展示的中文。
// 关键：陈旧状态必须由响应体里的 priceState 驱动，不能靠客户端去猜 Warning 头。
export const PRICE_UI_COPY = Object.freeze({
  fresh: Object.freeze({
    uiState: 'price_ready',
    badge: '实时价格',
    label: '',
    hint: '',
    cta: '立即下单',
  }),
  stale: Object.freeze({
    uiState: 'price_pending_confirmation',
    badge: PENDING_CONFIRMATION_LABEL,
    label: PENDING_CONFIRMATION_LABEL,
    hint: '当前显示的是缓存价格，下单前需确认实时价格',
    cta: '确认实时价格',
  }),
  unavailable: Object.freeze({
    uiState: 'price_pending_confirmation',
    badge: PENDING_CONFIRMATION_LABEL,
    label: PENDING_CONFIRMATION_LABEL,
    hint: '实时价格暂时不可用，请确认后再下单',
    cta: '确认实时价格',
  }),
});

// 把服务端价格响应翻译成客户端视图模型。
// 不变量：只有 priceState === 'fresh' 时 purchasable 才为 true；
// stale 的旧价只进 referencePrice（参考价），currentPrice 为 null，按钮必须禁用。
export function toPriceViewModel(response) {
  if (!response || typeof response !== 'object' || !response.priceState) {
    throw new PriceError('非法的价格响应，无法生成视图状态', { code: 'INVALID_PRICE_RESPONSE' });
  }
  const copy = PRICE_UI_COPY[response.priceState];
  if (!copy) throw new PriceError(`未知价格状态：${response.priceState}`, { code: 'UNKNOWN_PRICE_STATE' });

  const fresh = response.priceState === 'fresh';
  const pending = !fresh;
  return Object.freeze({
    sku: response.sku,
    priceState: response.priceState,
    uiState: copy.uiState,
    // 界面上明确的陈旧/待确认状态文案。
    label: fresh ? null : copy.label,
    badge: copy.badge,
    hint: copy.hint,
    cta: copy.cta,
    purchasable: fresh,
    confirmationRequired: pending,
    // 可成交价格：只有 fresh 才有。
    currentPrice: fresh ? response.price : null,
    currentPriceText: fresh ? formatPrice(response.price, response.currency) : null,
    // 陈旧时的缓存旧价仅作参考展示，并附带年龄，绝不作为下单价格。
    referencePrice: response.priceState === 'stale' ? response.price : null,
    referencePriceText: response.priceState === 'stale' ? formatPrice(response.price, response.currency) : null,
    currency: response.currency ?? DEFAULT_CURRENCY,
    staleAgeSeconds: response.ageSeconds ?? null,
    staleAgeText: response.ageSeconds != null ? formatAge(response.ageSeconds) : null,
    asOf: response.asOf ?? null,
    tierId: response.tierId ?? null,
    tierLabel: response.tierLabel ?? null,
    reason: response.reason ?? null,
  });
}

// 把秒数格式成「59 分钟」这类人读年龄，供待确认提示使用。
export function formatAge(ageSeconds) {
  const s = Math.max(0, Math.floor(Number(ageSeconds) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

// 客户端下单闸门：视图模型必须是 fresh 已确认。返回 true 或抛 PriceNotConfirmedError。
export function assertPriceConfirmed(viewModel) {
  if (!canPlaceOrder(viewModel)) {
    throw new PriceNotConfirmedError(
      `${PENDING_CONFIRMATION_LABEL}：实时价格尚未确认，不能直接下单`,
      { viewModel },
    );
  }
  return true;
}

export function canPlaceOrder(viewModel) {
  return !!viewModel
    && viewModel.priceState === 'fresh'
    && viewModel.purchasable === true
    && viewModel.currentPrice != null
    && Number.isFinite(Number(viewModel.currentPrice));
}

// 「确认实时价格」动作：客户端在待确认状态下点击，走一次实时查询。
// 只接受 fresh；拿到 stale/unavailable 就抛 PriceConfirmationError，界面保持拦截。
// 同一 sku+category 的并发确认合并为同一次查询（防连点/多组件同时触发）。
export function createPriceConfirmer({ getPrice } = {}) {
  if (typeof getPrice !== 'function') {
    throw new TypeError('createPriceConfirmer 需要注入 reader.getPrice');
  }
  const inflight = new Map();

  function confirm(sku, category) {
    const key = `${category ?? '_'}:${String(sku)}`;
    const existing = inflight.get(key);
    if (existing) return existing;

    const task = (async () => {
      try {
        const response = await getPrice(String(sku), category);
        const viewModel = toPriceViewModel(response);
        if (viewModel.priceState !== 'fresh') {
          throw new PriceConfirmationError(
            `实时价格仍未确认（${response.priceState}${response.reason ? `/${response.reason}` : ''}）`,
            { response },
          );
        }
        return viewModel;
      } finally {
        inflight.delete(key);
      }
    })();

    inflight.set(key, task);
    return task;
  }

  return { confirm, get inflightSize() { return inflight.size; } };
}

// 服务端下单网关：交易层的硬闸门。
// 无论客户端传什么价格/状态，下单时都实时回源计价；价格服务故障直接拒单，
// 不查缓存、不降级——这是「旧价不可能成交」的最终保证，绕过客户端也拦得住。
export function createOrderGateway({ fetchLivePrice, now = () => Date.now(), orders = [] } = {}) {
  if (typeof fetchLivePrice !== 'function') {
    throw new TypeError('createOrderGateway 需要注入 fetchLivePrice(sku)');
  }
  // 与 stale.mjs 的金额路径规则对齐：/order/create 命中 mustRevalidate 的 /order 前缀，必须回源。
  if (!mustRevalidate(ORDER_PRICE_PATH)) {
    throw new Error(`下单路径 ${ORDER_PRICE_PATH} 必须被 mustRevalidate 判定为需要回源`);
  }

  async function placeOrder({ sku, quantity = 1, category = null, clientPrice = null, clientPriceState = null } = {}) {
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new PriceError(`下单数量必须是正整数，收到：${String(quantity)}`, { code: 'INVALID_QUANTITY' });
    }
    if (sku === undefined || sku === null || String(sku) === '') {
      throw new PriceError('下单缺少 sku', { code: 'MISSING_SKU' });
    }

    let live;
    try {
      live = await fetchLivePrice(String(sku));
    } catch (cause) {
      // 金额路径不允许降级：价格服务不可用 -> 拒单，且不写任何订单。
      throw new PriceRevalidationError(`下单前实时计价失败，为避免按旧价成交已拒单：sku=${String(sku)}`, { sku: String(sku), cause });
    }

    const unitPrice = validateLivePrice(live?.price ?? live, sku);
    const currency = live?.currency ?? DEFAULT_CURRENCY;
    const totalAmount = roundMoney(unitPrice * qty);

    // 客户端展示价只作漂移证据：能解析成非负金额就记录，垃圾值（'abc'/对象）置 null，
    // 绝不让证据字段的解析问题阻断一笔按实时价成立的订单，更不会反向采用它计价。
    let clientPriceNumber = null;
    if (clientPrice !== null && clientPrice !== undefined && clientPrice !== '') {
      clientPriceNumber = parsePrice(clientPrice);
    }

    // 记录客户端展示价与服务端实时价的漂移（事故里客户端一直拿着活动价 99）。
    // 服务端永远按实时价成交；漂移只作证据与后续提示。
    let priceDrift = null;
    if (clientPriceNumber !== null && clientPriceNumber !== unitPrice) {
      priceDrift = Object.freeze({
        clientPrice: clientPriceNumber,
        livePrice: unitPrice,
        delta: roundMoney(unitPrice - clientPriceNumber),
      });
    }

    const at = now();
    const order = Object.freeze({
      id: `ORD-${String(sku)}-${orders.length + 1}-${at.toString(36)}`,
      sku: String(sku),
      category,
      quantity: qty,
      unitPrice,
      currency,
      totalAmount,
      // 成交价格来源只能是实时回源。
      priceSource: 'live-revalidation',
      pricedAt: isoAt(at),
      clientPrice: clientPriceNumber,
      clientPriceState,
      priceDrift,
      status: 'created',
    });
    orders.push(order);
    return order;
  }

  return { placeOrder, orders };
}

// 一键装配：共享同一个缓存与时钟，读路径/确认/下单围绕同一套价格事实。
export function createPriceSystem({ fetchLivePrice, now = () => Date.now(), catalog, cache } = {}) {
  const priceCache = cache ?? createPriceCache({ now });
  const reader = createPriceReader({ fetchLivePrice, cache: priceCache, now, catalog });
  const confirmer = createPriceConfirmer({ getPrice: reader.getPrice });
  const gateway = createOrderGateway({ fetchLivePrice, now });
  return Object.freeze({
    cache: priceCache,
    reader,
    confirmer,
    gateway,
    getPrice: reader.getPrice.bind(reader),
    toViewModel: toPriceViewModel,
    assertConfirmed: assertPriceConfirmed,
    canOrder: canPlaceOrder,
  });
}
