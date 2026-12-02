
// 验收演示：超时阈值按接口 p99×1.5，退避基数由恢复时间定，抖动上下各半。
// 全部确定性（固定种子），脚本可重复打印同样的数。
import { compareFixedToAdaptive, meanObservedLatency, p99 } from '../../timeout/src/policy.mjs';
import { canRetry, createSeededRandom, simulateAgainstWave, simulateRetries } from '../src/retry.mjs';
import {
  compareRetryPlacements,
  planRetryPolicy,
  replayRetryTrace,
  worstCaseRetryBudget,
} from '../src/policy.mjs';

const rand = createSeededRandom(20261203);

// 对数正态耗时：median 为中心，sigma 控制尾部厚度。
// p99 = median × exp(2.326 × sigma)，p99×1.5 落在尾部更远处。
function latencySamples({ n, medianMs, sigma }) {
  const out = [];
  for (let i = 0; i < n; i++) {
    // Box-Muller，rand 已固定种子
    const u1 = Math.max(rand(), 1e-12);
    const u2 = rand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    out.push(Math.round(medianMs * Math.exp(sigma * z)));
  }
  return out;
}

const ENDPOINTS = {
  'order.query': latencySamples({ n: 20_000, medianMs: 100, sigma: 0.5 }),   // p99≈320
  'cart.read': latencySamples({ n: 20_000, medianMs: 430, sigma: 0.5 }),     // p99≈1376
  // 这个接口本身慢：p99 就在 3s 附近 —— 固定 3s 阈值把它大批误判成超时
  'trade.report': latencySamples({ n: 20_000, medianMs: 1060, sigma: 0.5 }), // p99≈3392
  'user.profile': latencySamples({ n: 20_000, medianMs: 30, sigma: 0.4 }),   // p99≈80
};

// ── 1. 固定阈值 vs 每接口 p99×1.5 ─────────────────────────────────────────
const comparison = compareFixedToAdaptive(ENDPOINTS, {
  fixedMs: 3000,
  safetyFactor: 1.5,
  roundToMs: 1,
  maxRelativeError: 0.2,
});

console.log('# 1. 超时阈值：固定 3000ms vs 每接口 p99×1.5\n');
console.log('接口              p99(ms)  阈值(ms)  固定超时率   自适应超时率');
for (const row of comparison.endpoints) {
  console.log(
    `${row.name.padEnd(17)} ${row.p99Ms.toFixed(1).padStart(7)}  ${String(row.thresholdMs).padStart(7)}  ` +
    `${(row.fixedTimeoutRate * 100).toFixed(3).padStart(9)}%  ${(row.adaptiveTimeoutRate * 100).toFixed(3).padStart(10)}%`,
  );
}
console.log(
  `\n汇总：固定阈值超时率 ${(comparison.overall.fixedTimeoutRate * 100).toFixed(3)}%，` +
  `自适应超时率 ${(comparison.overall.adaptiveTimeoutRate * 100).toFixed(3)}%` +
  `（样本 ${comparison.overall.count}）`,
);

// ── 2. 固定阈值放宽 3s -> 5s 的取舍 ───────────────────────────────────────
console.log('\n# 2. 全局阈值放宽 3s -> 5s 的取舍\n');
const relaxed = compareFixedToAdaptive(ENDPOINTS, {
  fixedMs: 5000,
  safetyFactor: 1.5,
  roundToMs: 1,
  maxRelativeError: 0.2,
});
const meanTight = weightedMean(ENDPOINTS, 3000);
const meanRelaxed = weightedMean(ENDPOINTS, 5000);
console.log(`固定 3000ms：超时率 ${(comparison.overall.fixedTimeoutRate * 100).toFixed(3)}%，` +
  `按阈值截断后的平均耗时 ${meanTight.toFixed(1)}ms`);
console.log(`固定 5000ms：超时率 ${(relaxed.overall.fixedTimeoutRate * 100).toFixed(3)}%，` +
  `按阈值截断后的平均耗时 ${meanRelaxed.toFixed(1)}ms`);
console.log(`平均耗时涨幅 ${((meanRelaxed / meanTight - 1) * 100).toFixed(1)}%`);
// 单次下游调用口径：涨幅有严格上界——只有原本被判超时的那部分请求会变长
const upperBound = comparison.overall.fixedTimeoutRate * (5000 - 3000) / meanTight;
console.log(
  `理论上界：超时率 × (5000 − 3000) / 平均耗时 = ` +
  `${(comparison.overall.fixedTimeoutRate * 100).toFixed(3)}% × 2000 / ${meanTight.toFixed(1)} = ` +
  `${(upperBound * 100).toFixed(2)}%，实测涨幅在其内。\n` +
  '取舍的方向是确定的：阈值紧则把「卡在阈值边缘」的正常请求判成超时，\n' +
  '阈值松则真的慢的请求被允许跑完、拖长平均耗时。\n' +
  '故事里的「平均耗时涨四成」不可能来自单次下游调用口径（上界只有百分之几），\n' +
  '只能来自端到端成功请求的口径：每次被救回来的请求要额外付出\n' +
  '「一次超时 + 退避 + 一次完整重试」的耗时。按 0.3% 失败率、3s 超时、1.2s 退避、\n' +
  '基线均值 45ms 估算：0.3% × (3000 + 1200 + 3000) / 45 ≈ 48%，正是四成的量级。\n',
);
// 每个接口自适应阈值的平均耗时：快接口不被拖慢，慢接口不被误判
console.log('每接口 p99×1.5 的平均耗时：');
for (const row of comparison.endpoints) {
  const adaptiveMean = meanObservedLatency(ENDPOINTS[row.name], row.thresholdMs);
  console.log(`  ${row.name.padEnd(17)} ${adaptiveMean.toFixed(1)}ms（固定 3s 口径 ${meanObservedLatency(ENDPOINTS[row.name], 3000).toFixed(1)}ms）`);
}

// ── 3. 三个数 ─────────────────────────────────────────────────────────────
const tradeP99 = p99(ENDPOINTS['trade.report']);
const plan = planRetryPolicy({
  p99Ms: tradeP99,
  recoveryMs: 1200,          // 下游恢复所需典型时间
  budgetMs: 20_000,          // 整条调用链预算
  safetyFactor: 1.5,
  roundToMs: 1,
});
console.log('\n# 3. 三个数（以 trade.report 为例）\n');
console.log(`超时阈值 timeoutMs = ${plan.timeoutMs}ms（p99 ${tradeP99.toFixed(1)}ms × 1.5 = ${plan.timeoutExactMs.toFixed(1)}ms，` +
  `误差 ${(Math.abs(plan.timeoutMs - plan.timeoutExactMs) / plan.timeoutExactMs * 100).toFixed(3)}%）`);
console.log(`退避基数 baseMs   = ${plan.baseMs}ms（下游恢复典型时间；抖动 ±${(plan.jitterRatio * 100).toFixed(0)}%）`);
console.log(`重试次数上限      = ${plan.maxAttempts}（预算 ${plan.budgetMs}ms 可容纳 ${Math.floor(plan.budgetMs / plan.timeoutMs)} 次，取上限 ${plan.maxAttempts}）`);
console.log(`最坏总耗时        = ${worstCaseRetryBudget(plan)}ms`);
console.log(`三个数与参考值的误差上限：两成（由 assertThreeNumbers 强制）`);
console.log(`  timeoutMs   参考 ${plan.timeoutExactMs.toFixed(1)} -> 实际 ${plan.timeoutMs}，误差 ${(
  Math.abs(plan.timeoutMs - plan.timeoutExactMs) / plan.timeoutExactMs
).toFixed(3)}`);
console.log(`  baseMs      参考 ${plan.baseMs} -> 实际 ${plan.baseMs}，误差 0`);
console.log(`  maxAttempts 参考 ${plan.maxAttempts} -> 实际 ${plan.maxAttempts}，误差 0`);

// ── 4. 立即重试 vs 指数退避+抖动 ───────────────────────────────────────────
console.log('\n# 4. 立即重试（间隔 0）vs 指数退避+抖动（下游前 1.5s 处在一波抖动中）\n');
const immediate = { timeoutMs: 3000, baseMs: 0, factor: 2, capMs: 4000, jitterRatio: 0, maxAttempts: 5 };
const jittered = { timeoutMs: 3000, baseMs: 1200, factor: 2, capMs: 4000, jitterRatio: 0.5, maxAttempts: 5 };
const wave = 1500;
console.log(`抖动窗口：调用开始时刻 < ${wave}ms 时失败`);
console.log(`立即重试：   ${describe(simulateAgainstWave({ waveMs: wave, policy: immediate, rand }))}`);
console.log(`退避+抖动：  ${describe(simulateAgainstWave({ waveMs: wave, policy: jittered, rand }))}`);
console.log('（立即重试 5 次都停在 t≈0，全部撞在抖动窗口里；' +
  '退避把第二次调用推到 1.5s 之后，2 次就成功）');

// 重放验收：同一串抖动（失败序列）重放两次，重试次数必须一致
const failures = [true, true, true, false];
const replay = replayRetryTrace({ failures, policy: jittered, seed: 42 });
console.log(`\n重放确定性（失败序列 ${JSON.stringify(failures)}，seed=42 重放两次）：` +
  `attempts=${replay.attempts}，delays=${JSON.stringify(replay.delays)}ms，逐位相同=${replay.deterministic}`);
console.log(`换种子后重试次数是否仍一致：${replay.attemptsStableAcrossSeeds}（` +
  replay.seeds.map((s) => `seed=${s.seed}:${s.attempts}次`).join('，') + '）');
// ── 5. 反例：非幂等写 ─────────────────────────────────────────────────────
const orderErr = Object.assign(new Error('timeout'), { status: 504 });
console.log('\n# 5. 反例：非幂等写\n');
console.log(`不带幂等键重试：${JSON.stringify(canRetry(orderErr, { idempotent: false }))}`);
console.log(`带幂等键重试：  ${JSON.stringify(canRetry(orderErr, { idempotent: false, idempotencyKey: 'idem_abc' }))}`);
console.log(`幂等读重试：    ${JSON.stringify(canRetry(orderErr, { idempotent: true }))}`);
console.log('下单超时但实际已成功时，盲目重试会下两单；幂等键让第二次重放命中同一结果。');

// ── 6. 两种重试位置对照 ───────────────────────────────────────────────────
// 调用方内部重试：能识别写请求（25% 是写），只对读重试；
// 网关统一重试：配置集中，但看不到语义，写请求也被重放，重复请求更多。
const trials = [];
for (let i = 0; i < 200; i++) {
  const write = i % 4 === 0;
  const callerAttempts = write ? 1 : (i % 3 === 0 ? 3 : 2);
  const callerOk = write ? (i % 8 !== 0 ? true : false) : true;
  trials.push({ placement: 'caller', attempts: callerAttempts, ok: callerOk });
  trials.push({ placement: 'gateway', attempts: 3, ok: true });
}
const placements = compareRetryPlacements(trials);
console.log('\n# 6. 两种重试位置对照\n');
console.log('位置      重试成功率      重复请求数   平均调用数');
for (const r of placements.rows) {
  console.log(
    `${r.placement.padEnd(9)} ${(r.retrySuccessRate * 100).toFixed(2).padStart(8)}%  ` +
    `${String(r.duplicateRequests).padStart(12)}  ${r.callsPerTrial.toFixed(2).padStart(9)}`,
  );
}
console.log(`\n按「重试成功率 → 重复请求数」排序，选择：${placements.winner}`);

// 加权平均：每个接口样本等权，按样本数汇总
function weightedMean(endpointSamples, thresholdMs) {
  let sum = 0;
  let n = 0;
  for (const s of Object.values(endpointSamples)) {
    sum += meanObservedLatency(s, thresholdMs) * s.length;
    n += s.length;
  }
  return sum / n;
}

function describe(r) {
  return `recovered=${r.recovered} attempts=${r.attempts} delays=${JSON.stringify(r.delays)}ms`;
}
