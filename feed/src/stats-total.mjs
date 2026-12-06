// 近似总数：依据表统计信息给出的采样密度估算，显式标记为估算值。
//
// 比价站靠总数判断是否抓完，但游标分页要拿精确总数只能全扫一遍
// （大表太慢）。数据库的统计信息（PostgreSQL 的 pg_class.reltuples /
// relpages 与 ANALYZE 采样）已经给出了「每个数据块平均多少行」的密度：
//
//   ρ = (1/m) Σ rows(b_i)        （m 个采样块的平均行数 = 采样密度）
//   T̂ = round(ρ · B)            （B = 表的数据块总数）
//
// T̂ 是估计值，响应必须带 estimated:true 与来源；验收要求相对误差 ≤ 20%。

// 确定性伪随机（mulberry32），让采样可复现、测试可断言。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rnd() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 由实际行集构造「表统计」：把行按物理块容量分块，模拟 ANALYZE
// 按比例抽取若干块并记录每块存活行数。生产环境里这份对象来自
// pg_class / pg_stats，不需要在请求时全扫表。
export function buildBlockStats(rows, { blockSize = 64, sampleRatio = 0.25, seed = 20261207, table = 'products' } = {}) {
  const size = Math.max(1, Number(blockSize) || 64);
  const totalBlocks = Math.max(1, Math.ceil(rows.length / size));
  const blockCounts = [];
  for (let b = 0; b < totalBlocks; b += 1) {
    blockCounts.push(rows.slice(b * size, (b + 1) * size).length);
  }
  return sampleBlockStats(blockCounts, { blockSize: size, sampleRatio, seed, table });
}

// 直接由每块行数构造统计（可用于模拟有死元组/填充不均的真实表）。
// minSampledBlocks 保证采样密度有统计意义：小表本来就块少，ANALYZE 会全采。
export function sampleBlockStats(blockCounts, { blockSize = 64, sampleRatio = 0.25, seed = 20261207, table = 'products', minSampledBlocks = 8 } = {}) {
  const counts = Array.isArray(blockCounts) ? blockCounts.map((n) => Number(n) || 0) : [];
  const totalBlocks = counts.length;
  if (totalBlocks === 0) {
    return { table, kind: 'block_density', blockSize, totalBlocks: 0, sampledBlocks: [], sampledBlockCount: 0 };
  }
  const rnd = mulberry32(seed);
  const order = counts.map((_, i) => i);
  // Fisher–Yates 洗牌后取前 sampleCount 个块（无放回采样）
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const byRatio = Math.round(totalBlocks * sampleRatio);
  const sampleCount = Math.min(totalBlocks, Math.max(1, byRatio, Math.min(minSampledBlocks, totalBlocks)));
  const sampledBlocks = order.slice(0, sampleCount)
    .sort((a, b) => a - b)
    .map((block) => ({ block, rows: counts[block] }));
  return { table, kind: 'block_density', blockSize, totalBlocks, sampledBlocks, sampledBlockCount: sampledBlocks.length };
}

// 密度估算法：ρ × 总块数。
export function estimateTotalFromDensity(stats) {
  const samples = stats?.sampledBlocks ?? [];
  if (stats?.totalBlocks === 0 || samples.length === 0) {
    return { total: 0, estimated: true, source: 'table_stats:block_density', density: 0, sampledBlocks: 0, totalBlocks: 0 };
  }
  const density = samples.reduce((sum, b) => sum + (Number(b.rows) || 0), 0) / samples.length;
  const total = Math.round(density * stats.totalBlocks);
  return {
    total,
    estimated: true,
    source: 'table_stats:block_density',
    method: 'sampled_block_density',
    density: Number(density.toFixed(4)),
    sampledBlocks: samples.length,
    totalBlocks: stats.totalBlocks,
  };
}

// pg_class.reltuples 路径：规划器在 ANALYZE 后给出的估算存活行数。
export function estimateTotalFromReltuples({ reltuples, relpages = null, table = 'products' } = {}) {
  return {
    total: Math.max(0, Math.round(Number(reltuples) || 0)),
    estimated: true,
    source: 'pg_class.reltuples',
    method: 'catalog_statistics',
    relpages,
    table,
  };
}

// 统一入口：优先块密度统计，其次 reltuples。
export function estimateTotal(stats) {
  if (!stats) return estimateTotalFromReltuples({ reltuples: 0 });
  if (stats.kind === 'block_density' || Array.isArray(stats.sampledBlocks)) return estimateTotalFromDensity(stats);
  if (Number.isFinite(stats.reltuples)) return estimateTotalFromReltuples(stats);
  return estimateTotalFromDensity(stats);
}

export function relativeError(estimate, exact) {
  if (exact === 0) return estimate === 0 ? 0 : 1;
  return Math.abs(estimate - exact) / exact;
}

// 验收门：估算误差不得超过 bound（题面要求两成）。
export function withinErrorBound(estimate, exact, bound = 0.2) {
  return relativeError(estimate, exact) <= bound + Number.EPSILON;
}
