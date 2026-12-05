#!/usr/bin/env node
// 一键复跑：执行 cookie 模块的跨站进入仿真、三个结论核算与全部不变量，
// 把机器可读证据写到仓库根 artifacts/，任一不变量失败则退出码 1。
// 用法：node cookie/verify.mjs（在仓库根或任意目录均可，路径按本文件位置解析）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVerification } from './src/entry-sim.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const artifactsDir = path.join(root, 'artifacts');
fs.mkdirSync(artifactsDir, { recursive: true });

const { ok, conclusions } = runVerification();

const writeJson = (name, data) => {
  fs.writeFileSync(path.join(artifactsDir, name), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};

writeJson('cookie-conclusions.json', conclusions);
writeJson('cookie-replay.json', {
  entryString: conclusions.entryString,
  replay: conclusions.replay,
});
writeJson('cookie-sim.json', {
  entryString: conclusions.entryString,
  profileRuns: conclusions.profileRuns,
  modeMatrix: conclusions.checks.mode,
  pathCheck: conclusions.checks.path,
  writeGate: conclusions.checks.gate,
  tokenMechanics: conclusions.checks.tokens,
  storageUsability: conclusions.storageComparison.usabilityMatrix,
});

const c = conclusions.conclusions;
const line = (s) => console.log(s);
line('== cookie 跨站会话整改：核验结果 ==');
line(`进入串: ${conclusions.entryString}`);
line('');
for (const item of c) {
  const t = item.tolerance;
  line(`[${item.label}] ${item.key}`);
  line(`  结论: ${item.answer}`);
  line(`  三个数之数值: ${item.number} — ${item.numberMeaning}`);
  if (t) line(`  两成核对: actual=${t.actual ?? ''} reference=${t.reference ?? ''} 相对误差=${(t.error * 100).toFixed(2)}% within20%=${t.within}`);
  if (item.key === 'domainScope' && item.toleranceConsistency) {
    const t2 = item.toleranceConsistency;
    line(`  一致性核对: fixedDistinctSids=${item.evidence.fixedDistinctSids} splitDistinctSids=${item.evidence.splitDistinctSids} 误差=${(t2.error * 100).toFixed(2)}% within20%=${t2.within}`);
  }
  line('');
}

const s = conclusions.storageComparison;
line('[两种存法对照与选型]');
for (const r of s.ranking) {
  line(`  ${r.option}: 跨站可用性=${r.crossSiteUsability} 成本=${r.costHours}h 成本效用=${r.costUtility} 加权分=${r.score}`);
}
line(`  权重: usability=${s.weights.usability} cost=${s.weights.cost} -> 选定: ${s.chosen}（rank 第一: ${s.ranking[0].option}）`);
line(`  权重±20%邻域赢家稳定: ${s.sensitivity.bandStable}; 成本冲击赢家: ${s.sensitivity.costShockWinner}`);
line('');

line('[重放]');
line(`  独立两次哈希相等: ${conclusions.replay.independent.equal} (${conclusions.replay.independent.hashA})`);
line(`  同一世界连续重放相等: ${conclusions.replay.sameWorld.equal}; 第二次 mints=${conclusions.replay.sameWorld.countersAfterSecond.mints}`);
line(`  固定配置登录状态序列: ${conclusions.replay.loginStateSequenceFixed.map((e) => `${e.id}:${e.user ?? 'anon'}`).join(' ')}`);
line('');

line(`[不变量] ${conclusions.invariants.filter((i) => i.ok).length}/${conclusions.invariants.length} 通过`);
for (const inv of conclusions.invariants) {
  line(`  ${inv.ok ? 'PASS' : 'FAIL'}  ${inv.id} — ${inv.detail}`);
}
line('');
line(`证据文件: ${path.relative(root, path.join(artifactsDir, 'cookie-conclusions.json'))} 等 3 个 JSON`);
line(ok ? 'VERIFY OK' : 'VERIFY FAILED');

process.exit(ok ? 0 : 1);
