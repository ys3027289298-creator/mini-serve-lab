// 权威商品库：下架（delist）只改这里的状态。
//
// 事故里这是唯一的权威数据源：下架操作把 status 从 on_sale 改成 off_shelf，
// 但详情缓存和购物车快照都是它的下游。下游任何一层都不能替代它做状态裁决——
// 结算前必须回到这里读当前状态。

export const PRODUCT_STATUS = Object.freeze({
  ON_SALE: 'on_sale',
  OFF_SHELF: 'off_shelf',
});

export function createProductCatalog(seed = [], { now = () => Date.now() } = {}) {
  const db = new Map();

  for (const product of seed) {
    if (!product?.sku) throw new Error('商品缺少 sku');
    db.set(product.sku, { status: PRODUCT_STATUS.ON_SALE, price: null, ...product });
  }

  return {
    // 写入/更新商品（测试与后台用）
    put(product) {
      if (!product?.sku) throw new Error('商品缺少 sku');
      db.set(product.sku, { status: PRODUCT_STATUS.ON_SALE, price: null, ...product });
      return this.get(product.sku);
    },

    // 读取当前商品；返回浅拷贝，调用方改不到库里的权威记录
    get(sku) {
      const p = db.get(sku);
      return p ? { ...p } : null;
    },

    // 下架：事故中运营只调用了这一步，没有通知任何缓存
    delist(sku, { reason = 'manual', at } = {}) {
      const p = db.get(sku);
      if (!p) throw new Error(`下架失败，商品不存在：${sku}`);
      p.status = PRODUCT_STATUS.OFF_SHELF;
      p.offShelfReason = reason;
      p.delistedAt = at ?? now();
      return { ...p };
    },

    // 重新上架（回归/误下架恢复用）
    relist(sku, { at } = {}) {
      const p = db.get(sku);
      if (!p) throw new Error(`上架失败，商品不存在：${sku}`);
      p.status = PRODUCT_STATUS.ON_SALE;
      p.offShelfReason = null;
      p.relistedAt = at ?? now();
      return { ...p };
    },

    all() {
      return [...db.values()].map((p) => ({ ...p }));
    },

    size() {
      return db.size;
    },
  };
}
