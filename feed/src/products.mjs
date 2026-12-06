// 商品库（内存版，模拟线上 products 表）。
//
// 关键约定：
// - 排序键 K(p) = [createdAt, id]，createdAt 是写入路径盖的写入时间，
//   id 是自增唯一主键；同批写入 createdAt 相同也能靠 id 决出全序。
// - 业务字段（price/stock/name/status）的更新不碰排序键，
//   因此稳定游标在商品改价、改库存后依然有效。
// - 表统计（ANALYZE 产物）只在 refreshStats 时重建，请求路径只读快照，
//   所以「近似总数」不需要每次全扫。

import { cursorPageStrict, productSortKey, sortByKey } from '../../pagination/src/pagination.mjs';
import { buildBlockStats, estimateTotal } from './stats-total.mjs';

export const INCIDENT_HALF_MISSING = 'half-of-products-shown-out-of-stock';

// 生成确定性商品集。tieEvery>0 时，每 tieEvery 个商品共享一个写入时间戳，
// 用于验证「时间相同必须有第二排序键」。
export function makeProducts(size = 200, { startTs = 1_765_000_000_000, stepMs = 1000, tieEvery = 0 } = {}) {
  const out = [];
  for (let i = 0; i < size; i += 1) {
    const createdAt = tieEvery > 0 && i % tieEvery === 0
      ? startTs + Math.floor(i / tieEvery) * stepMs
      : startTs + i * stepMs;
    out.push({
      id: i + 1,
      sku: `SKU-${String(i + 1).padStart(6, '0')}`,
      name: `商品 ${i + 1}`,
      category: ['数码', '家电', '食品', '日用'][i % 4],
      price: Number((10 + (i % 50) + (i % 7) * 0.9).toFixed(2)),
      stock: i % 13 === 0 ? 0 : 100 + (i % 900),
      status: 'on_sale',
      createdAt,
    });
  }
  return out;
}

// 模拟抓取期间前插的新商品：写入时间晚于现有全部商品。
export function makeInsertedProduct(id, createdAt, patch = {}) {
  return {
    id,
    sku: `SKU-NEW-${String(id).padStart(6, '0')}`,
    name: `新上架商品 ${id}`,
    category: '数码',
    price: 19.9,
    stock: 500,
    status: 'on_sale',
    createdAt,
    ...patch,
  };
}

export function createProductStore(initial = [], { statsOptions = {} } = {}) {
  let rows = initial.map((p) => ({ ...p }));
  let pageQueries = 0;
  let statsRefreshes = 0;
  let stats = buildBlockStats(rows, statsOptions);

  return {
    // 只读快照（验证/模拟用；真实系统里是一次索引扫描）
    snapshot() { return rows.map((p) => ({ ...p })); },
    sorted(keyOf = productSortKey) { return sortByKey(rows, keyOf); },
    count() { return rows.length; },
    get(id) { return rows.find((p) => p.id === id) ?? null; },

    insert(product) {
      rows.push({ ...product });
      return product;
    },
    // 更新业务字段；默认不改 createdAt/id（排序键保持稳定）。
    update(id, patch = {}) {
      const p = rows.find((x) => x.id === id);
      if (!p) return null;
      const { id: _id, createdAt: _c, ...business } = patch;
      Object.assign(p, business);
      return p;
    },
    // 模拟「排序键对应的业务字段被改」或行被删除——旧游标因此失效。
    changeSortKey(id, nextKey) {
      const p = rows.find((x) => x.id === id);
      if (!p) return null;
      // nextKey 是完整新键 [createdAt, id]；这里改写 createdAt（键的第一列）
      p.createdAt = nextKey[0];
      return p;
    },
    remove(id) {
      const before = rows.length;
      rows = rows.filter((p) => p.id !== id);
      return rows.length < before;
    },

    // 游标分页查询：对应 SQL
    //   SELECT * FROM products
    //   WHERE (created_at, id) > ($1, $2)
    //   ORDER BY created_at ASC, id ASC LIMIT $n;
    cursorPage(opts = {}) {
      pageQueries += 1;
      return cursorPageStrict(rows, opts);
    },

    // 表统计快照（ANALYZE / pg_class）。请求路径读这个快照，不全扫。
    refreshStats(opts = {}) {
      statsRefreshes += 1;
      stats = buildBlockStats(rows, { ...statsOptions, ...opts });
      return stats;
    },
    tableStats() { return stats; },
    totalEstimate() { return estimateTotal(stats); },
    statsMetrics() { return { pageQueries, statsRefreshes }; },
  };
}
