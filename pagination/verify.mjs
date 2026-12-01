#!/usr/bin/env node
// pagination/verify.mjs
// 三个结论的可复现定量核验：
//   1) 游标组成与长度上界（字段宽度 -> base64 长度）
//   2) 新旧并存期 offset 下线判据（阈值随发布节奏，附采纳曲线模拟）
//   3) 跳页估算方式与误差（均匀 vs 集中时间分布，估算后修正到精确页）
// 同时在 20 万行 / 每页 20 行（正好 1 万页，对应“翻到第一万页”）上
// 验证同一份数据用游标翻两遍：行数相同、不重不漏、顺序一致。
// 运行：node pagination/verify.mjs  （退出码非 0 表示不变量被破坏）

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  keysetPage,
  encodeKeysetCursor,
  decodeKeysetCursor,
  keysetCursorMaxLength,
  estimatePageAnchor,
  shouldRetireOffset,
  OFFSET_RETIRE_POLICY,
  TIME_KEY_DIGITS,
  ID_KEY_DIGITS,
  GATEWAY_CURSOR_SAFE_LENGTH,
} from './src/pagination.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const N = 200_000;
const LIMIT = 20; // 后台列表常用页大小；N / LIMIT = 10000 页
const STORY_PAGE = 10_000;
const T0 = 1_735_689_600; // 2025-01-01T00:00:00Z 的 Unix 秒

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 均匀时间分布：每个秒桶固定 8 条（同一秒多条重复），密度恒定，数组即 (t,id) 全序。
function buildUniform(n, perSecond = 8) {
  const rows = new Array(n);
  for (let i = 0; i < n; i += 1) {
    rows[i] = { id: i + 1, createdAt: T0 + Math.floor(i / perSecond) };
  }
  return rows;
}

// 集中时间分布：85% 的行挤进时间轴 1% 宽的突发窗口（批量导入/热点时段），
// 其余 15% 均匀散布在 30 天跨度上。
function buildConcentrated(n, seed = 20261202) {
  const rand = mulberry32(seed);
  const span = 30 * 24 * 3600;
  const burstStart = T0 + Math.floor(span * 0.4);
  const burstWidth = Math.floor(span * 0.01);
  const rows = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = rand() < 0.85
      ? burstStart + Math.floor(rand() * burstWidth)
      : T0 + Math.floor(rand() * span);
    rows[i] = { id: i + 1, createdAt: t };
  }
  rows.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  return rows;
}

// 用复合游标把整份快照翻完，收集 id 序列、页数与遇到的最大游标长度。
function fullPass(rows, limit) {
  const ids = [];
  let cursor = null;
  let pages = 0;
  let maxCursorLength = 0;
  for (;;) {
    const p = keysetPage(rows, { cursor, limit });
    pages += 1;
    for (const r of p.items) ids.push(r.id);
    if (p.next) {
      maxCursorLength = Math.max(maxCursorLength, p.next.length);
      if (!decodeKeysetCursor(p.next)) throw new Error('生成的游标无法解码');
    }
    if (!p.next) break;
    cursor = p.next;
    if (pages > Math.ceil(rows.length / limit) + 2) throw new Error('游标翻页未终止');
  }
  return { ids, pages, maxCursorLength };
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    mean: sum / values.length,
    median: sorted[Math.floor(sorted.length / 2)],
    max: sorted[sorted.length - 1],
  };
}

// 对所有目标页跑线性估算，统计修正行数与相对偏差。
function evaluateLinearEstimator(rows, limit) {
  const totalPages = Math.ceil(rows.length / limit);
  const corrections = [];
  const relErrors = [];
  let deep = null;
  for (let page = 1; page <= totalPages; page += 1) {
    const e = estimatePageAnchor(rows, { page, limit });
    corrections.push(e.correctionRows);
    if (e.targetOffset > 0) relErrors.push(e.correctionRows / e.targetOffset);
    if (page === STORY_PAGE) deep = e;
  }
  const c = stats(corrections);
  const r = stats(relErrors);
  return {
    method: '时间值域线性分位插值 -> 二分锚点 -> 沿有序结果前后修正到精确页首',
    totalPages,
    evaluatedPages: totalPages,
    meanCorrectionRows: Number(c.mean.toFixed(2)),
    medianCorrectionRows: c.median,
    maxCorrectionRows: c.max,
    meanRelativeOffsetError: Number(r.mean.toFixed(4)),
    meanCorrectionPages: Number((c.mean / limit).toFixed(3)),
    storyPage10000: deep ? {
      targetOffset: deep.targetOffset,
      anchorIndex: deep.anchorIndex,
      correctionRows: deep.correctionRows,
      correctionDirection: deep.correctionDirection,
    } : null,
  };
}

// 对照方案：按时间桶直方图做密度感知的分位估算（数据库里等价于按时间桶 count 再插值），
// 先估出目标页对应的时间，再二分定位锚点行，统计与线性法同样的修正行数。
// 集中分布下误差应显著下降，说明误差来自“线性假设 vs 真实密度”，而非游标机制本身。
function anchorIndexByTimeAsc(rows, tHat) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].createdAt >= tHat) hi = mid;
    else lo = mid + 1;
  }
  return Math.min(lo, rows.length - 1);
}

function evaluateHistogramEstimator(rows, limit, bucketCount = 200) {
  const tMin = rows[0].createdAt;
  const tMax = rows[rows.length - 1].createdAt;
  const width = (tMax - tMin) / bucketCount || 1;
  const counts = new Array(bucketCount).fill(0);
  for (const r of rows) {
    const b = Math.min(bucketCount - 1, Math.floor((r.createdAt - tMin) / width));
    counts[b] += 1;
  }
  const totalPages = Math.ceil(rows.length / limit);
  const corrections = [];
  for (let page = 1; page <= totalPages; page += 1) {
    const target = (page - 1) * limit;
    // 找到累计行数跨过目标偏移的时间桶
    let cumBefore = 0;
    let bucket = bucketCount - 1;
    for (let b = 0; b < bucketCount; b += 1) {
      if (cumBefore + counts[b] > target || b === bucketCount - 1) { bucket = b; break; }
      cumBefore += counts[b];
    }
    const inBucket = counts[bucket] || 1;
    const q = Math.min(1, Math.max(0, (target - cumBefore) / inBucket));
    const estimatedTime = tMin + bucket * width + q * width;
    const anchor = anchorIndexByTimeAsc(rows, estimatedTime);
    corrections.push(Math.abs(anchor - target));
  }
  const c = stats(corrections);
  return { bucketCount, meanCorrectionRows: Number(c.mean.toFixed(2)), medianCorrectionRows: c.median, maxCorrectionRows: c.max };
}

// ---- 1) 游标组成与长度 ----
const fieldBound = keysetCursorMaxLength();
const sampleCursor = encodeKeysetCursor(T0 + 123456, 9_876_543_210); // 含 10 位以上 id 的示例
const uniform = buildUniform(N, 8);
const concentrated = buildConcentrated(N);

function maxCursorLengthOver(rows) {
  let m = 0;
  for (const r of rows) m = Math.max(m, encodeKeysetCursor(r.createdAt, r.id).length);
  return m;
}
const actualMaxUniform = maxCursorLengthOver(uniform);
const actualMaxConcentrated = maxCursorLengthOver(concentrated);

// ---- 不变量：同一份数据游标翻两遍 ----
const pass1 = fullPass(uniform, LIMIT);
const pass2 = fullPass(uniform, LIMIT);
const sortedIds = uniform.map((r) => r.id);
const invariant = {
  rows: N,
  pageSize: LIMIT,
  totalPages: Math.ceil(N / LIMIT),
  pass1Rows: pass1.ids.length,
  pass2Rows: pass2.ids.length,
  uniqueIdsPass1: new Set(pass1.ids).size,
  twoPassesIdenticalSequence: JSON.stringify(pass1.ids) === JSON.stringify(pass2.ids),
  matchesSortedCompositeOrder: pass1.ids.every((id, i) => id === sortedIds[i]),
  noDuplicateNoMissing: pass1.ids.length === N && new Set(pass1.ids).size === N,
};

// ---- 2) 兼容期判据与发布节奏模型 ----
// 老客户端占比按指数衰减建模 r(d)=exp(-d/tau)；tau 体现发布节奏：
// 强制更新一个窗口内强制升级，tau 小；渐进灰度+升级滞后，tau 大。
const cadenceModel = {
  forced: { tauDays: 3, threshold: OFFSET_RETIRE_POLICY.forced.maxOldRatio },
  gradual: { tauDays: 28, threshold: OFFSET_RETIRE_POLICY.gradual.maxOldRatio },
  mixed: { tauDays: 14, threshold: OFFSET_RETIRE_POLICY.mixed.maxOldRatio },
};
const cadence = {};
for (const [name, m] of Object.entries(cadenceModel)) {
  const crossingDays = m.tauDays * Math.log(1 / m.threshold);
  const atThreshold = shouldRetireOffset({ oldClientRatio: m.threshold, cadence: name });
  const justAbove = shouldRetireOffset({ oldClientRatio: m.threshold + 0.001, cadence: name });
  cadence[name] = {
    tauDays: m.tauDays,
    retirementThreshold: m.threshold,
    daysToCrossThreshold: Number(crossingDays.toFixed(1)),
    weeksToCrossThreshold: Number((crossingDays / 7).toFixed(1)),
    policyAtThresholdRetires: atThreshold.retire,
    policyJustAboveDoesNotRetire: !justAbove.retire,
  };
}

// ---- 3) 跳页估算误差 ----
const jumpUniform = evaluateLinearEstimator(uniform, LIMIT);
const jumpConcentrated = evaluateLinearEstimator(concentrated, LIMIT);
const histogramUniform = evaluateHistogramEstimator(uniform, LIMIT);
const histogramConcentrated = evaluateHistogramEstimator(concentrated, LIMIT);

const report = {
  generatedAt: new Date().toISOString(),
  scenario: { rows: N, pageSize: LIMIT, totalPages: N / LIMIT, storyDeepPage: STORY_PAGE },
  conclusion1_cursor: {
    composition: 'base64url(UTF-8(`${created_at_seconds}:${auto_increment_id}`))，键序 (created_at, id)，方向随 ORDER BY',
    fieldWidthsDigits: { timeSeconds: TIME_KEY_DIGITS, autoIncrementIdBigint: ID_KEY_DIGITS },
    maxLengthByFieldWidthChars: fieldBound,
    gatewayTruncationSafeLineChars: GATEWAY_CURSOR_SAFE_LENGTH,
    sampleCursorWithWideId: sampleCursor,
    sampleCursorLength: sampleCursor.length,
    actualMaxLengthUniform200k: actualMaxUniform,
    actualMaxLengthConcentrated200k: actualMaxConcentrated,
    withinGatewayLine: fieldBound <= GATEWAY_CURSOR_SAFE_LENGTH,
  },
  conclusion2_compatibility: {
    criterion: '老客户端（offset 参数/旧版本）活跃请求占比 <= 按发布节奏设定的阈值时，下线 offset 路径',
    thresholdsByCadence: {
      forcedUpdate: OFFSET_RETIRE_POLICY.forced.maxOldRatio,
      gradualRollout: OFFSET_RETIRE_POLICY.gradual.maxOldRatio,
      mixedOrUnknown: OFFSET_RETIRE_POLICY.mixed.maxOldRatio,
    },
    adoptionSimulation: cadence,
  },
  conclusion3_pageJump: {
    estimator: '按主导键 created_at 在值域上线性插值目标分位 -> 二分定位锚点行 -> 前后修正到精确页首',
    uniformTimeDistribution: jumpUniform,
    concentratedTimeDistribution: jumpConcentrated,
    histogramBaselineComparison: { uniform: histogramUniform, concentrated: histogramConcentrated },
    note: '修正后页内容与精确 offset 切片逐行一致；误差只体现为修正扫描的行数',
  },
  invariantDoublePass: invariant,
};

writeFileSync(path.join(here, 'verification-results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

// 控制台摘要（trace 里可见）
const line = '─'.repeat(72);
console.log(line);
console.log('分页改造定量核验（node pagination/verify.mjs）');
console.log(line);
console.log(`[1] 游标组成：base64url("createdAt秒:自增id")，复合全序 (t,id)`);
console.log(`    字段宽度 t=${TIME_KEY_DIGITS} 位 / id=${ID_KEY_DIGITS} 位 -> 长度上界 ${fieldBound} 字符`);
console.log(`    网关截断设计线 ${GATEWAY_CURSOR_SAFE_LENGTH} 字符；20 万行实测最长 ${Math.max(actualMaxUniform, actualMaxConcentrated)} 字符；宽 id 示例 ${sampleCursor} (${sampleCursor.length})`);
console.log(`[2] 兼容期下线判据：老客户端占比 <= 阈值`);
console.log(`    强制更新阈值 ${cadence.forced.retirementThreshold}（模拟 ${cadence.forced.daysToCrossThreshold} 天 / ${cadence.forced.weeksToCrossThreshold} 周降到阈值下）`);
console.log(`    渐进更新阈值 ${cadence.gradual.retirementThreshold}（模拟 ${cadence.gradual.daysToCrossThreshold} 天 / ${cadence.gradual.weeksToCrossThreshold} 周）`);
console.log(`    混合节奏阈值 ${cadence.mixed.retirementThreshold}（模拟 ${cadence.mixed.daysToCrossThreshold} 天）`);
console.log(`[3] 跳页估算（${jumpUniform.totalPages} 个目标页全量统计，页大小 ${LIMIT}）`);
console.log(`    均匀分布：平均修正 ${jumpUniform.meanCorrectionRows} 行（中位 ${jumpUniform.medianCorrectionRows}，最大 ${jumpUniform.maxCorrectionRows}），平均相对偏差 ${jumpUniform.meanRelativeOffsetError}`);
console.log(`    集中分布：平均修正 ${jumpConcentrated.meanCorrectionRows} 行（中位 ${jumpConcentrated.medianCorrectionRows}，最大 ${jumpConcentrated.maxCorrectionRows}），平均相对偏差 ${jumpConcentrated.meanRelativeOffsetError}`);
console.log(`    直方图对照：均匀 ${histogramUniform.meanCorrectionRows} 行 / 集中 ${histogramConcentrated.meanCorrectionRows} 行`);
console.log(`    第 ${STORY_PAGE} 页（均匀）：估算锚点 ${jumpUniform.storyPage10000.anchorIndex} vs 目标 ${jumpUniform.storyPage10000.targetOffset}，修正 ${jumpUniform.storyPage10000.correctionRows} 行`);
console.log(line);
console.log('双遍不变量：', JSON.stringify(invariant, null, 2));

const ok = invariant.noDuplicateNoMissing
  && invariant.twoPassesIdenticalSequence
  && invariant.matchesSortedCompositeOrder
  && fieldBound <= GATEWAY_CURSOR_SAFE_LENGTH
  && cadence.forced.policyAtThresholdRetires
  && cadence.gradual.policyJustAboveDoesNotRetire;
if (!ok) {
  console.error('VERIFY FAILED：不变量或判据校验未通过');
  process.exit(1);
}
console.log('VERIFY OK：三个结论已计算并写入 pagination/verification-results.json');
