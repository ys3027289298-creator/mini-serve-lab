// 购物车：加购时保存的商品快照只是展示草稿，绝不能作为结算依据。
//
// 事故第二处缺口：加购时没有重新校验商品状态，商品在加购之后被下架，
// 结算仍按加购时快照里的 on_sale 状态算。修复后，下单前的最后一步
// （checkout.mjs 的 validateCart/checkout）会按商品库当前状态逐件重校验，
// 并把结果 writeBack 到每一条购物车条目上，供页面展示"哪一件失效、为什么"。

export function normalizeQty(qty) {
  const n = qty ?? 1;
  if (!Number.isInteger(n) || n <= 0) throw new Error('购物车数量必须是正整数');
  return n;
}

export function createCart({ now = () => Date.now() } = {}) {
  // sku -> 购物车行（同一 sku 合并数量）
  const items = new Map();

  // 加购：记录当时快照（仅展示/比价用），不做"永远有效"的承诺
  function add(input = {}) {
    const sku = input.sku;
    if (!sku) throw new Error('加购商品缺少 sku');
    const qty = normalizeQty(input.qty);
    const name = input.name ?? String(sku);

    const existing = items.get(sku);
    if (existing) {
      existing.qty += qty;
      return view();
    }

    items.set(sku, {
      sku,
      name,
      qty,
      addedAt: now(),
      // 加购时刻的状态/价格快照：结算时不得信任
      snapshot: {
        status: input.status ?? 'on_sale',
        price: input.price ?? null,
        name,
      },
      // 最近一次下单前校验的回写结果；null 表示还没校验过
      validation: null,
    });
    return view();
  }

  function remove(sku) {
    return items.delete(sku);
  }

  function clear() {
    items.clear();
  }

  function lines() {
    return [...items.values()];
  }

  function getLine(sku) {
    const line = items.get(sku);
    return line ? { ...line, snapshot: { ...line.snapshot } } : null;
  }

  // 把校验报告逐件回写到购物车条目：用户/前端据此看到失效件与原因。
  // 回写不删除条目——保留条目并打 invalid 标记，比直接静默移除更符合
  // "让用户看到是哪一件失效了、为什么失效"。
  function writeBack(report) {
    for (const verdict of report?.items ?? []) {
      const line = items.get(verdict.sku);
      if (line) line.validation = { ...verdict };
    }
    return view();
  }

  function project(line) {
    const v = line.validation;
    const state = v == null ? 'unchecked' : v.ok ? 'valid' : 'invalid';
    return {
      sku: line.sku,
      name: line.name,
      qty: line.qty,
      addedAt: line.addedAt,
      snapshot: { ...line.snapshot },
      validation: v ? { ...v } : null,
      // 派生状态，前端直接用
      state,
      blocked: state === 'invalid',
    };
  }

  // 购物车视图（含最近一次校验回写）
  function view() {
    const projected = lines().map(project);
    return {
      items: projected,
      count: projected.length,
      totalQty: projected.reduce((sum, i) => sum + i.qty, 0),
      invalidCount: projected.filter((i) => i.blocked).length,
    };
  }

  return {
    add,
    remove,
    clear,
    lines,
    getLine,
    writeBack,
    view,
    size: () => items.size,
  };
}
