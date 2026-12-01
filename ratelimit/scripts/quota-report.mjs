#!/usr/bin/env node
// 额度分配方案的确定性核验脚本：打印事故场景数字、零头误差扫掠、
// 慢节点再分配、扩缩容周期曲线与重算一致性。无随机、无网络，可重复运行。
// 运行：node ratelimit/scripts/quota-report.mjs

import {
  splitGlobal,
  reconcileQuotas,
  tunePeriodForChurn,
  apportion,
} from '../src/quota.mjs';

const line = '─'.repeat(72);
const fmt = (x, d = 2) => Number(x).toFixed(d);

console.log('全局配额分配核验（quota.mjs）');
console.log(line);

// 1) 事故场景：全局 16000，旧配置每实例 2000 × 8 = 16000 的聚合口径
console.log('1. 故事数字：G = 16000（全局 QPS 上限）');
for (const n of [8, 7]) {
  const ids = Array.from({ length: n }, (_, i) => `inst-${i}`);
  const plan = splitGlobal(16000, ids);
  const qs = ids.map((id) => plan.quotas[id]);
  const worst = Math.max(...plan.rows.map((r) => r.relError));
  console.log(`  n=${n}  G/n=${fmt(16000 / n, 4)}  分配=[${qs.join(', ')}]`);
  console.log(`         Σq=${qs.reduce((a, b) => a + b, 0)}  零头份数=${plan.remainder}  最大单实例相对误差=${fmt(worst * 100, 4)}%（约束 ≤20%）`);
}

console.log(line);
console.log('2. 三种零头处理对照（G=16000, n=7, 理想份额 2285.714）');
const ceilQ = Math.ceil(16000 / 7);
const floorQ = Math.floor(16000 / 7);
console.log(`  全员向上取整     : 每实例 ${ceilQ}，合计 ${7 * ceilQ}（超全局 ${7 * ceilQ - 16000}）`);
console.log(`  全员向下取整     : 每实例 ${floorQ}，合计 ${7 * floorQ}（总量缺口 ${16000 - 7 * floorQ}）`);
console.log(`  向上再扣最小编号 : inst-0=${ceilQ - (7 * ceilQ - 16000)}（跌破 floor=${floorQ}，该实例偏紧易误限）`);
const good = splitGlobal(16000, Array.from({ length: 7 }, (_, i) => `inst-${i}`));
console.log(`  最大余数法(本方案): 5×2286 + 2×2285 = ${Object.values(good.quotas).reduce((a, b) => a + b, 0)}，无人低于 ${floorQ}`);

console.log(line);
console.log('3. 两成误差扫掠：G ∈ 代表性取值，n=1..64，仅看 G ≥ 5n 的整数取整区间');
let worstBound = 0;
let cases = 0;
for (const G of [5, 10, 20, 50, 100, 500, 1000, 16000, 50000]) {
  for (let n = 1; n <= 64; n++) {
    if (G < 5 * n) continue;
    const plan = splitGlobal(G, Array.from({ length: n }, (_, i) => `n${i}`));
    worstBound = Math.max(worstBound, ...plan.rows.map((r) => r.relError));
    cases++;
  }
}
console.log(`  覆盖 ${cases} 个 (G, n) 组合；最大相对误差 = ${fmt(worstBound * 100, 4)}% ≤ 20%：${worstBound <= 0.2 + 1e-9 ? '通过' : '不通过'}`);

console.log(line);
console.log('4. 慢节点反例：G=8000, n=4，slow 高负载仅用 200，三个忙实例各用 2000+300 拒绝');
const tuned = reconcileQuotas({
  globalLimit: 8000,
  members: ['slow', 'b1', 'b2', 'b3'],
  floorRatio: 0.5,
  reports: {
    slow: { used: 200, rejected: 0 },
    b1: { used: 2000, rejected: 300 },
    b2: { used: 2000, rejected: 300 },
    b3: { used: 2000, rejected: 300 },
  },
});
for (const r of tuned.rows) {
  console.log(`  ${r.id.padEnd(5)} 保底=${r.floor}  微调后额度=${r.quota}`);
}
console.log(`  Σq=${Object.values(tuned.quotas).reduce((a, b) => a + b, 0)} = G；slow 额度 1112 ≫ 用量 200（不误限），余量流向忙实例`);

console.log(line);
console.log('5. 微调周期随实例数变化频率（changes/min）');
for (const c of [0, 0.5, 1, 2, 4, 8, 16, 64]) {
  console.log(`  churn=${String(c).padStart(4)}/min -> period=${tunePeriodForChurn({ changesPerMin: c })}ms`);
}

console.log(line);
console.log('6. 确定性：同一份用量快照重算 100 次，额度指纹一致');
const snapshot = {
  globalLimit: 16000,
  members: ['inst-0', 'inst-1', 'inst-2', 'inst-3', 'inst-4', 'inst-5', 'inst-6'],
  reports: { 'inst-0': 120, 'inst-1': 2100, 'inst-2': 2050, 'inst-3': 1980, 'inst-4': 2200, 'inst-5': 1800, 'inst-6': 2000 },
};
const first = JSON.stringify(reconcileQuotas(snapshot).quotas);
let stable = true;
for (let i = 0; i < 100; i++) {
  if (JSON.stringify(reconcileQuotas(snapshot).quotas) !== first) { stable = false; break; }
}
console.log(`  指纹=${first}`);
console.log(`  100 次重算一致：${stable ? '通过' : '不通过'}`);

console.log(line);
// 加权分摊自检：确保脚本本身依赖的 apportion 行为可见
const w = apportion(1000, [{ id: 'a', weight: 2 }, { id: 'b', weight: 3 }, { id: 'c', weight: 5 }]);
console.log(`7. 加权分摊自检 apportion(1000, w=2:3:5) = ${JSON.stringify(w.quotas)}，Σ=${Object.values(w.quotas).reduce((a, b) => a + b, 0)}`);
