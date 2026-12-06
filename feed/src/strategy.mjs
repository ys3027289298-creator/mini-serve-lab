// 分页路线取舍：偏移 vs 游标，各算一次「实现成本」与「数据完整性」，
// 按这两个指标挑一条。结论由仿真数据与成本清单共同驱动，不是拍脑袋。

import { makeProducts, makeInsertedProduct } from './products.mjs';
import { runOffsetCrawl, runCursorCrawl, traversalErrorRate } from './drift.mjs';

export const ACCEPTABLE_ERROR = 0.2; // 题面：三者误差都不超过两成

// 标准漂移剧本：200 个初始商品、每页 20；抓取期间（10 个页边界）
// 每页抓完后都有 10 个新商品前插（比价站并发高、写入持续），共插入 100 个。
// 最终真值 300。该强度下旧 offset 链路每个页边界稳定漏/重一批，
// 遗漏率约 1/3，与题面「一半商品显示缺货」同量级；游标链路零误差。
export function standardDriftScript() {
  const N = 200;
  const PAGES = 10;
  const BATCH = 10;
  const initial = makeProducts(N, { startTs: 1_765_000_000_000, stepMs: 1000 });
  const batches = [];
  let nextId = N + 1;
  let ts = 1_765_000_000_000 + N * 1000;
  for (let b = 0; b < PAGES; b += 1) {
    const batch = [];
    for (let j = 0; j < BATCH; j += 1) {
      ts += 1000;
      batch.push(makeInsertedProduct(nextId, ts));
      nextId += 1;
    }
    batches.push(batch);
  }
  return { initial, insertBatches: batches, pageSize: 20 };
}

// 实现成本清单：每条机制是一项需要写/改/运维的工作，权重为相对复杂度。
// 成本分 = Σ(项数 × 权重)；同时给出代码触点数与契约改动，便于人工复核。
export const COST_CHECKLIST = {
  offset: [
    { item: 'OFFSET/LIMIT 切片（已有 offsetPage）', weight: 1, touchpoints: 1 },
    { item: '响应带总数 COUNT(*)（大表全扫，或另建估算）', weight: 3, touchpoints: 1 },
    { item: '抓取方按页码/偏移翻页（契约不变，兼容最好）', weight: 1, touchpoints: 1 },
    { item: '并发写入下的重复/遗漏：分页机制本身无解，只能靠快照/锁/短事务缓解', weight: 4, touchpoints: 0 },
    { item: '漂移一致性验证与对账', weight: 2, touchpoints: 1 },
  ],
  cursor: [
    { item: '唯一稳定复合排序键 (写入时间, id) 与元组比较', weight: 3, touchpoints: 1 },
    { item: '游标版本信封编解码（base64url JSON）', weight: 2, touchpoints: 1 },
    { item: '游标失效识别（键精确匹配）+ 显式错误码/HTTP 状态', weight: 3, touchpoints: 2 },
    { item: '表统计密度近似总数并标记 estimated', weight: 3, touchpoints: 1 },
    { item: '抓取方改为跟随 nextCursor，遇 CURSOR_INVALID 显式重启', weight: 2, touchpoints: 1 },
    { item: '索引 (created_at, id) 支撑键范围扫描', weight: 2, touchpoints: 1 },
    { item: '按来源限流与链接去会话参数（事故另外两处，两条路线都要做）', weight: 3, touchpoints: 2 },
  ],
};

export function implementationCost(strategy) {
  const items = COST_CHECKLIST[strategy] ?? [];
  const score = items.reduce((sum, it) => sum + it.weight, 0);
  const touchpoints = items.reduce((sum, it) => sum + it.touchpoints, 0);
  return { strategy, score, touchpoints, items };
}

// 跑两条路线的完整性对比（同一剧本）。
export function compareCompleteness(script = standardDriftScript()) {
  const offset = runOffsetCrawl(script.initial, {
    pageSize: script.pageSize,
    insertBatches: script.insertBatches,
  });
  const cursor = runCursorCrawl(script.initial, {
    pageSize: script.pageSize,
    insertBatches: script.insertBatches,
  });
  return {
    truthCount: offset.finalCount,
    offset: {
      missingCount: offset.missingCount,
      duplicateCount: offset.duplicateCount,
      missingRate: Number(offset.missingRate.toFixed(4)),
      errorRate: Number(traversalErrorRate(offset).toFixed(4)),
      withinGuard: traversalErrorRate(offset) <= ACCEPTABLE_ERROR,
    },
    cursor: {
      missingCount: cursor.missingCount,
      duplicateCount: cursor.duplicateCount,
      missingRate: Number(cursor.missingRate.toFixed(4)),
      errorRate: Number(traversalErrorRate(cursor).toFixed(4)),
      withinGuard: traversalErrorRate(cursor) <= ACCEPTABLE_ERROR,
    },
  };
}

// 决策：先看数据完整性门（误差 ≤ 两成），再在达标路线里比成本。
// offset 在漂移剧本下误差远超两成（且机制性无法消除），直接出局；
// cursor 误差为 0，虽然实现成本更高，仍是唯一满足完整性指标的路线。
export function chooseStrategy(script = standardDriftScript()) {
  const completeness = compareCompleteness(script);
  const costs = {
    offset: implementationCost('offset'),
    cursor: implementationCost('cursor'),
  };
  const candidates = ['offset', 'cursor'].filter((s) => completeness[s].withinGuard);
  let choice = null;
  if (candidates.length === 1) choice = candidates[0];
  else if (candidates.length > 1) choice = candidates.sort((a, b) => costs[a].score - costs[b].score)[0];
  return {
    choice,
    guard: ACCEPTABLE_ERROR,
    completeness,
    costs: {
      offset: { score: costs.offset.score, touchpoints: costs.offset.touchpoints },
      cursor: { score: costs.cursor.score, touchpoints: costs.cursor.touchpoints },
    },
    rationale: choice === 'cursor'
      ? '游标路线在写入漂移下集合误差为 0，满足 ≤20% 门；偏移路线误差随插入量累积且机制性漏项，加总数也不能修复（反例）。游标成本更高（复合键/失效识别/估算总数/抓取方改造），但数据完整性是本次事故的硬指标。'
      : '没有路线同时满足完整性门，需要额外机制。',
    counterexample: '只给 offset 响应加 total 而不改分页方式：total 只告诉抓取方总页数，偏移在插入漂移下照样重复与遗漏（见 completeness.offset）。',
  };
}
