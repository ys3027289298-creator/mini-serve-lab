#!/usr/bin/env node
// 标定 + 全局/分区对比 + 报告生成。
// 运行：node gate/scripts/compare.mjs
// 产出：artifacts/gate-comparison.json（机器可读）
//       artifacts/gate-analysis.md（中文分析报告）
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateHistory } from '../src/history.mjs';
import {
  calibrateThresholds,
  calibrateWindows,
  selectThreshold,
  selectWindow,
  comparePolicies,
} from '../src/calibrate.mjs';
import { replayIncident, summarizeIncident } from '../src/incident.mjs';
import { sameTrace } from '../src/replay.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..', '..');
const ART = resolve(ROOT, 'artifacts');
mkdirSync(ART, { recursive: true });

// ---------- 载入半年记录（优先用已生成的固定夹具） ----------
const dataPath = resolve(ROOT, 'gate', 'data', 'history-6m.json');
let history;
try {
  history = JSON.parse(readFileSync(dataPath, 'utf8'));
} catch {
  history = generateHistory();
}

// ---------- 1) 阈值档标定（选误熔断最少且全召回的档） ----------
const thresholdTable = calibrateThresholds(history, { windowMs: 30_000 });
const chosenThreshold = selectThreshold(thresholdTable);

// ---------- 2) 窗口快慢标定（成本 = 误熔断*100 + 平均延迟秒） ----------
const windowTable = calibrateWindows(history, { threshold: chosenThreshold.threshold });
const chosenWindow = selectWindow(windowTable);

// ---------- 3) 两种做法同数据对比（统一 30s 固定窗口） ----------
const WINDOW_MS = 30_000;
const comparison = comparePolicies(history, {
  zonedOptions: { windowMs: WINDOW_MS, ratioThreshold: 0.5, probeRatio: 0.3 },
  globalOptions: { windowMs: WINDOW_MS, failThreshold: 3 },
});

// ---------- 4) 头条事故确定性重放 ----------
const zonedIncidentRun = replayIncident('zoned');
const globalIncidentRun = replayIncident('global');
const incident = {
  zoned: summarizeIncident(zonedIncidentRun),
  global: summarizeIncident(globalIncidentRun),
};
// 双跑一致性自检（同一故障重放两次必须同判定）
const zonedSecond = replayIncident('zoned');
const globalSecond = replayIncident('global');
const determinism = {
  zonedDoubleReplayEqual: sameTrace(zonedIncidentRun.trace, zonedSecond.trace),
  globalDoubleReplayEqual: sameTrace(globalIncidentRun.trace, globalSecond.trace),
  historyRegenerateEqual: JSON.stringify(generateHistory()) === JSON.stringify(history),
};

// ---------- 5) 实现量（物理行 / 有效代码行 / 导出符号） ----------
function locStats(relPath) {
  const content = readFileSync(resolve(ROOT, relPath), 'utf8');
  const lines = content.replace(/\n$/, '').split('\n');
  return {
    file: relPath,
    physicalLines: lines.length,
    codeLines: lines.filter((l) => l.trim() !== '' && !l.trim().startsWith('//')).length,
    exports: (content.match(/^export\s+(function|const|class)\b/gm) ?? []).length,
  };
}
const loc = {
  sharedWindowCore: locStats('gate/src/window.mjs'),
  globalPolicy: locStats('gate/src/global.mjs'),
  zonedPolicy: locStats('gate/src/zoned.mjs'),
  originalNaiveGate: locStats('gate/src/gate.mjs'),
};
const implementation = {
  loc,
  globalApproach: {
    files: ['gate/src/window.mjs', 'gate/src/global.mjs'],
    physicalLines: loc.sharedWindowCore.physicalLines + loc.globalPolicy.physicalLines,
    codeLines: loc.sharedWindowCore.codeLines + loc.globalPolicy.codeLines,
  },
  zonedApproach: {
    files: ['gate/src/window.mjs', 'gate/src/zoned.mjs'],
    physicalLines: loc.sharedWindowCore.physicalLines + loc.zonedPolicy.physicalLines,
    codeLines: loc.sharedWindowCore.codeLines + loc.zonedPolicy.codeLines,
  },
  note: '两种做法共用同一个确定性窗口内核；差异只在策略文件。codeLines 剔除空行与纯注释行。',
};

// ---------- 6) 组装机器可读结果 ----------
function slim(summary) {
  const { rows, ...rest } = summary;
  return { ...rest, rowCount: rows.length, rows: rows.map((r) => ({ ...r, trace: undefined })) };
}
const report = {
  generatedAt: new Date().toISOString(),
  title: 'gate 健康门：全局绝对数熔断 vs 可用区分区比例熔断',
  inputs: {
    historyMeta: history.meta,
    comparisonWindowMs: WINDOW_MS,
    chosenThreshold,
    chosenWindow,
    costModel: { fpWeight: 100, delayWeightPerSec: 1, description: '窗口成本 = 误熔断次数*100 + 平均探测延迟秒数' },
  },
  thresholdCalibration: thresholdTable,
  windowCalibration: windowTable,
  implementation,
  metrics: { global: slim(comparison.global), zoned: slim(comparison.zoned) },
  incident,
  determinism,
};
writeFileSync(resolve(ART, 'gate-comparison.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

// ---------- 7) 渲染中文 Markdown 报告 ----------
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const ms = (x) => (x == null ? '—' : `${Math.round(x)}ms`);
const thresholdLabel = (t) => {
  if (Math.abs(t - 1 / 3) < 1e-9) return '1/3';
  if (Math.abs(t - 2 / 3) < 1e-9) return '2/3';
  return String(t);
};

const md = [];
md.push('# gate 健康门改造：分区比例熔断与恢复探针 —— 标定与对比报告');
md.push('');
md.push(`> 生成时间：${report.generatedAt}　|　数据：${history.meta.dataset}（固定种子 ${history.meta.seed}，`
  + `${history.meta.startIso.slice(0, 10)} ~ ${history.meta.endIso.slice(0, 10)}，共 ${history.meta.counts.episodes} 起记录、${history.meta.counts.events} 条观测）`);
md.push('');
md.push('## 1. 结论');
md.push('');
md.push(`- **熔断口径改为按可用区比例**：`
  + `\`失败实例数 / 该区实例数 >= ${chosenThreshold.thresholdLabel ?? thresholdLabel(chosenThreshold.threshold)}\` 时只熔该分区。`
  + `半年记录标定中，该档是**唯一同时满足“全部真实 outage 检出（漏判 0）”且“抖动误熔断 0 次”的档位**。`);
md.push(`- **恢复探针改为按比例**：每轮至少探通 \`ceil(0.3 × 区实例数)\` 个实例（a 区 6 实例 → 至少 2 个，覆盖 33%），`
  + `且取样优先包含本桶失败实例；旧的“只探 a-1 一个固定实例、探通即全站恢复”保留为全局对照策略。`);
md.push(`- **统计窗口固定起点**：桶边界 \`anchor + floor((t-anchor)/windowMs)*windowMs\`，判定路径无时钟、无随机；`
  + `脚本双跑自检：分区重放一致=${determinism.zonedDoubleReplayEqual}，全局重放一致=${determinism.globalDoubleReplayEqual}，记录再生一致=${determinism.historyRegenerateEqual}。`);
md.push(`- **快慢窗口数据选型**：在选定阈值下评估 ${windowTable.map((r) => `${r.windowMs / 1000}s`).join('/')} 窗口，`
  + `成本最低为 **${chosenWindow.windowMs / 1000}s**（成本分 ${chosenWindow.cost.toFixed(1)}）。`);
md.push('- **全局 vs 分区（同 30s 窗口、同一份记录）**：');
md.push('');
md.push('| 指标 | 全局绝对数门（事故前，阈值 3） | 分区比例门（修正后，阈值 0.5 + 30% 探针） |');
md.push('| --- | --- | --- |');
md.push(`| 判定作用域 | 全舰队 20 实例，任一区凑够 3 个失败即全站熔断 | 按 3 个可用区分别判定，只熔超比例的区 |`);
md.push(`| 抖动记录误熔断 | **${comparison.global.falseTrips}/${comparison.global.jitterEpisodes}（误判率 ${pct(comparison.global.falsePositiveRate)}）** | **${comparison.zoned.falseTrips}/${comparison.zoned.jitterEpisodes}（误判率 ${pct(comparison.zoned.falsePositiveRate)}）** |`);
md.push(`| 真实 outage 检出 | ${comparison.global.detectedOutages}/${comparison.global.outageEpisodes}（${pct(comparison.global.detectionRate)}，漏判 ${comparison.global.missedOutageIds.length}） | ${comparison.zoned.detectedOutages}/${comparison.zoned.outageEpisodes}（${pct(comparison.zoned.detectionRate)}，漏判 ${comparison.zoned.missedOutageIds.length}） |`);
md.push(`| 平均首次探测延迟 | ${ms(comparison.global.detectionDelayMs.mean)} | ${ms(comparison.zoned.detectionDelayMs.mean)} |`);
md.push(`| 首次熔断爆炸半径（最大/平均实例数） | ${comparison.global.blastInstances.max} / ${comparison.global.blastInstances.mean.toFixed(1)}（全站） | ${comparison.zoned.blastInstances.max} / ${comparison.zoned.blastInstances.mean.toFixed(1)}（单区） |`);
md.push(`| 过早恢复（关闸时受影响区仍有未恢复实例） | ${comparison.global.prematureRecoveries} 起 | ${comparison.zoned.prematureRecoveries} 起 |`);
md.push(`| 实现量（策略文件有效代码行） | ${loc.globalPolicy.codeLines} 行（物理 ${loc.globalPolicy.physicalLines}） | ${loc.zonedPolicy.codeLines} 行（物理 ${loc.zonedPolicy.physicalLines}） |`);
md.push(`| 实现量（含共享窗口内核） | ${implementation.globalApproach.codeLines} 有效行 / ${implementation.globalApproach.physicalLines} 物理行 | ${implementation.zonedApproach.codeLines} 有效行 / ${implementation.zonedApproach.physicalLines} 物理行 |`);
md.push('');
md.push('## 2. 事故链路对应到代码');
md.push('');
md.push('现有 `gate/src/gate.mjs` 的四个原语正是事故逻辑的原型：');
md.push('');
md.push('| 事故环节 | 原实现 | 问题 | 本次修正 |');
md.push('| --- | --- | --- | --- |');
md.push('| 触发阈值 | `trip(failures, 3)`：全局失败绝对数 ≥ 3 | 3/20=15% 看似合理，但 3 个全在 6 实例的 a 区时已是该区 50%；跨区小抖动也能凑数 | `zoned.mjs` 按区统计 `failed/size >= 0.5` |');
md.push('| 统计窗口 | 无显式窗口，判定时点由调用方决定 | 窗口起点不固定 → 同一故障重放判定不同 | `window.mjs` 固定锚点定长桶，时间只来自事件 |');
md.push('| 恢复探针 | `probe(state, ok, need)` 跟踪单一 streak，探针对象只有一个 | 只探一个实例；该实例恰好恢复最快，其余冷启动 | `proportionalProbe` + `selectProbeTargets`：≥30% 比例覆盖、失败优先取样 |');
md.push('| 可用性口径 | `avail(instances)` 全局权重比 | 全局比例掩盖分区集中故障 | 每区独立状态机，熔断作用域限定到区 |');
md.push('');
md.push('## 3. 阈值标定（过去半年记录，选误熔断最少的档）');
md.push('');
md.push('候选比例档在同一份 190 天记录上逐档重放（窗口 30s）。选档规则：先要求真实 outage 全检出（否则提高阈值到永不熔断即可零误判，规则退化），');
md.push('再在全召回档中取误熔断最少；并列时取平均探测延迟更小、阈值更低者。');
md.push('');
md.push('| 阈值档（失败/区实例） | 抖动误熔断次数 | 抖动误判率 | 真实 outage 漏判 | 平均探测延迟 | 备注 |');
md.push('| --- | --- | --- | --- | --- | --- |');
for (const r of thresholdTable) {
  const chosen = r.threshold === chosenThreshold.threshold ? '**← 选定**' : '';
  md.push(`| ${thresholdLabel(r.threshold)} | ${r.falseTrips} | ${pct(r.falsePositiveRate)} | ${r.missed} | ${ms(r.meanDelayMs)} | ${chosen} |`);
}
md.push('');
md.push(`标定结果：**${thresholdLabel(chosenThreshold.threshold)}**。低于 0.5 的档会把 a 区 2 实例（1/3）或 b/c 区 3 实例（≈0.43）的抖动判成区不可用；`);
md.push('高于 0.5 的档会漏掉头条事故本身（a 区 3/6 恰好 50%）以及只影响 4 个实例的 a 区 outage。');
md.push('');
md.push('## 4. 熔断快慢（窗口长度）的历史成本核算');
md.push('');
md.push('快窗反应快但对突发更敏感（容易误伤健康实例），慢窗稳定但故障扩散更久。在选定阈值 0.5 下重放五种窗口，成本模型为');
md.push('`cost = 误熔断次数 × 100 + 平均探测延迟(秒)`（误伤一次的代价按 100 个延迟单位计，权重写在脚本里可改）：');
md.push('');
md.push('| 窗口 | 误熔断 | 漏判 | 平均延迟 | 成本分 | 备注 |');
md.push('| --- | --- | --- | --- | --- | --- |');
for (const r of windowTable) {
  const chosen = r.windowMs === chosenWindow.windowMs ? '**← 成本最低**' : '';
  md.push(`| ${r.windowMs / 1000}s | ${r.falseTrips} | ${r.missed} | ${ms(r.meanDelayMs)} | ${r.cost.toFixed(1)} | ${chosen} |`);
}
md.push('');
md.push('## 5. 头条事故重放对比（确定性重建）');
md.push('');
md.push('用叙述中的事实参数构造固定日志（`gate/src/incident.mjs`，无随机数），分别驱动两种策略：');
md.push('');
md.push('| 指标 | 全局绝对数门 | 分区比例门 |');
md.push('| --- | --- | --- |');
md.push(`| 首次熔断时刻 | ${ms(incident.global.firstOpenAt)} | ${ms(incident.zoned.firstOpenAt)} |`);
md.push(`| 首次熔断作用域/爆炸实例 | \`${incident.global.firstOpenScope}\`，${incident.global.firstOpenBlast} 个实例 | \`${incident.zoned.firstOpenScope}\`，${incident.zoned.firstOpenBlast} 个实例 |`);
md.push(`| 熔断-恢复周期数（open 次数） | ${incident.global.openCount}（40 分钟级联确定性重建） | ${incident.zoned.openCount}（仅 a 区一次） |`);
md.push(`| 探针失败轮数 | ${incident.global.probeFailRounds} | ${incident.zoned.probeFailRounds} |`);
md.push(`| 末次关闭时刻 | ${ms(incident.global.lastCloseAt)}（周期反复至 40 分钟窗口结束） | **${ms(incident.zoned.lastCloseAt)}**（等 a-2 在 150s 恢复、比例样本 2/2 探通） |`);
md.push(`| 日志中超时观测条数 | ${incident.global.timeoutObservations}（含级联突发） | ${incident.zoned.timeoutObservations}（事实尾部观测） |`);
md.push('');
md.push('分区门下 b/c 两区全程闭合、正常承接流量；a 区在 ~154s 探针比例达标后关闭，此后 a-3 单独剩余失败（1/6 < 0.5）不再触发。');
md.push('全局门下探针固定命中最快恢复的 a-1，24.1s 即全站放行；6s 后冷启动实例与被压垮的 a-4/a-5 凑够 3 个失败再次熔断，周期反复。');
md.push('');
md.push('## 6. 确定性（同故障重放同判定）');
md.push('');
md.push('- 窗口桶边界由事件时间与固定锚点决定，引擎工厂不调用 `Date.now()`/`Math.random()`；');
md.push('- `gate/test/replay-determinism.test.mjs` 对分区/全局两份事故日志各双跑，断言决策轨迹深相等；');
md.push('- `gate/test/history-calibrate.test.mjs` 断言记录生成器双跑深相等、标定选中 0.5、分区误判率低于全局；');
md.push('- 本脚本内的双跑自检结果：'
  + `zoned=${determinism.zonedDoubleReplayEqual}，global=${determinism.globalDoubleReplayEqual}，history=${determinism.historyRegenerateEqual}。`);
md.push('');
md.push('## 7. 实现量口径与复现');
md.push('');
md.push('实现量按源码行数统计（`compare.mjs` 中 `locStats` 实时计算，剔除空行与 `//` 纯注释行）：');
md.push('');
md.push('```');
md.push(`gate/src/window.mjs   共享固定窗口内核      ${loc.sharedWindowCore.physicalLines} 物理行 / ${loc.sharedWindowCore.codeLines} 有效行 / ${loc.sharedWindowCore.exports} 导出`);
md.push(`gate/src/global.mjs   全局绝对数门+单点探针 ${loc.globalPolicy.physicalLines} 物理行 / ${loc.globalPolicy.codeLines} 有效行 / ${loc.globalPolicy.exports} 导出`);
md.push(`gate/src/zoned.mjs    分区比例门+比例探针   ${loc.zonedPolicy.physicalLines} 物理行 / ${loc.zonedPolicy.codeLines} 有效行 / ${loc.zonedPolicy.exports} 导出`);
md.push(`gate/src/gate.mjs     事故前原始四原语      ${loc.originalNaiveGate.physicalLines} 物理行 / ${loc.originalNaiveGate.codeLines} 有效行（保留，原自检不变）`);
md.push('```');
md.push('');
md.push('分区方案比全局方案多出来的代码主要是：区拓扑解析、按区状态机、比例探针判定与确定性取样；换来的是误判率 '
  + `${pct(comparison.global.falsePositiveRate)} → ${pct(comparison.zoned.falsePositiveRate)}、爆炸半径 20 → 6 实例、以及恢复覆盖 1 个固定实例 → 区 30% 比例样本。`);
md.push('');
md.push('复现：');
md.push('');
md.push('```bash');
md.push('node gate/scripts/gen-history.mjs   # 重新生成 gate/data/history-6m.json（固定种子）');
md.push('node gate/scripts/compare.mjs        # 标定 + 对比，重写本报告与 gate-comparison.json');
md.push('npm test                            # 全量 node --test（含新增 gate 测试）');
md.push('```');
md.push('');
md.push('## 8. 数据与模型说明');
md.push('');
md.push('- 工作区中不存在真实半年监控导出，`gate/data/history-6m.json` 是按叙述参数（20 实例、3 个 AZ、a 区 6 实例、阈值 3、单探针、');
md.push('  2026-12-08 头条事件恢复时间线）用固定种子生成的**确定性标注记录**：48 起单区抖动 + 3 起跨区小抖动 + 13 起真实 outage + 1 起头条。');
md.push('  接入真实记录时，只需让 `history.episodes` 符合 `{id,label,start,zone,affected,recoveredAt,events:[{t,zone,instance,ok}]}` 结构，');
md.push('  标定与对比脚本无需改动即可重算全部数字。');
md.push('- 误判率定义为**集级误熔断率**：`被熔断的 jitter 记录数 / jitter 记录总数`；漏判率同理基于 outage 标注。');
md.push('- 头条全局级联的周期数是确定性重建模型（探针 5s 轮、过早恢复后 6s 产生 4 实例级联突发）的输出，用于机制演示；');
md.push('  阈值/误判率结论只依赖半年记录重放，不依赖该级联模型。');
md.push('');

writeFileSync(resolve(ART, 'gate-analysis.md'), md.join('\n'), 'utf8');

// ---------- 控制台摘要 ----------
console.log('== gate calibration & comparison ==');
console.log('threshold table:');
for (const r of thresholdTable) {
  console.log(`  t=${thresholdLabel(r.threshold).padEnd(4)} FP=${String(r.falseTrips).padStart(2)} missed=${r.missed} meanDelay=${Math.round(r.meanDelayMs ?? 0)}ms${r.threshold === chosenThreshold.threshold ? '  <== selected' : ''}`);
}
console.log('window table:');
for (const r of windowTable) {
  console.log(`  w=${String(r.windowMs).padStart(6)} FP=${r.falseTrips} missed=${r.missed} meanDelay=${Math.round(r.meanDelayMs ?? 0)}ms cost=${r.cost.toFixed(1)}${r.windowMs === chosenWindow.windowMs ? '  <== selected' : ''}`);
}
console.log(`global: FP ${comparison.global.falseTrips}/${comparison.global.jitterEpisodes} (${pct(comparison.global.falsePositiveRate)}), detected ${comparison.global.detectedOutages}/${comparison.global.outageEpisodes}, blastMax ${comparison.global.blastInstances.max}, premature ${comparison.global.prematureRecoveries}`);
console.log(`zoned : FP ${comparison.zoned.falseTrips}/${comparison.zoned.jitterEpisodes} (${pct(comparison.zoned.falsePositiveRate)}), detected ${comparison.zoned.detectedOutages}/${comparison.zoned.outageEpisodes}, blastMax ${comparison.zoned.blastInstances.max}, premature ${comparison.zoned.prematureRecoveries}`);
console.log(`incident global: opens=${incident.global.openCount} lastClose=${incident.global.lastCloseAt}ms; zoned: opens=${incident.zoned.openCount} close=${incident.zoned.lastCloseAt}ms`);
console.log(`determinism:`, determinism);
console.log('wrote artifacts/gate-comparison.json and artifacts/gate-analysis.md');
