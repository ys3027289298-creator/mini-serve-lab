#!/usr/bin/env node
// csrf/verify.mjs
// 跨站防护事故三结论的可复现核验：
//   结论 1 分流依据：防护方式由请求发起方（来源类型）决定，UA 不参与；
//                   固定混合流 25 条逐条对照手写期望，重放三轮决策序列完全一致。
//   结论 2 白名单精度：精确到完整路径，固定流路径审计 precision=100%；
//                   事故期前缀口径在同一批路径上把共享前缀的内部接口误放（precision 33%~50%）。
//   结论 3 缺失来源判定：无 Origin 时用自定义头佐证，有佐证进令牌校验、无佐证 fail-closed；
//                   6 条无 Origin 用例判定全部正确，UA 伪装不改变任何决策。
// 另：令牌方案 vs 双重提交，对真实校验函数跑 4 条攻击矩阵，按安全性降序、存储成本升序排序选同步令牌。
// 硬验收：纯函数三轮重放一致 + 真实 HTTP 两轮重放状态/判定一致且与纯函数一致 + 三结论对参考值误差 ≤ 20%。
// 运行：node csrf/verify.mjs   （退出码非 0 表示不变量被破坏）

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { withinTolerance } from './src/csrf.mjs';
import { analyzeScenario, runHttpReplay } from './src/scenario.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.join(here, 'results.json');
const failures = [];
const check = (cond, label, detail = null) => {
  if (!cond) failures.push({ label, detail });
};

const report = analyzeScenario();
const { conclusions, perCase, replay, uaInvariant, allCasesPass } = report;
const c1 = conclusions.c1RoutingBasis;
const c2 = conclusions.c2WhitelistPrecision;
const c3 = conclusions.c3MissingOrigin;
const scheme = conclusions.schemeComparison;

// ---------------------------------------------------------------------------
// 1) 逐条期望 + 重放一致性 + UA 不变性
// ---------------------------------------------------------------------------
check(allCasesPass, '混合流存在与手写期望不符的判定', report.failures);
check(replay.identical, '同一串请求纯函数重放三轮结果不一致', replay.sequences);
check(uaInvariant && c1.uaPairsAllSame, '存在随 User-Agent 改变的决策（UA 不应参与判定）');

// 允许总数也要与标签聚合一致（比两成容差更强的独立核对）
const expectedAllowCount = report.stream.filter((c) => c.expect.allow).length;
const actualAllowCount = replay.sequences[0].filter((r) => r.allow).length;
check(expectedAllowCount === actualAllowCount, `放行总数不符：期望 ${expectedAllowCount}，实际 ${actualAllowCount}`);

// ---------------------------------------------------------------------------
// 2) 三个结论：实测值 vs 手写参考值，误差不超过两成
// ---------------------------------------------------------------------------
const toleranceChecks = [
  { name: 'c1_routeConformancePct', actual: c1.routeConformancePct, reference: 100 },
  { name: 'c2_fixedExactPrecisionPct', actual: c2.fixedExact.precisionPct, reference: 100 },
  { name: 'c2_fixedExactRecallPct', actual: c2.fixedExact.recallPct, reference: 100 },
  { name: 'c3_missingOriginCorrectPct', actual: c3.correctPct, reference: 100 },
];
for (const t of toleranceChecks) {
  t.relError = t.reference === 0 ? (t.actual === 0 ? 0 : 1) : Math.abs(t.actual - t.reference) / t.reference;
  t.within20pct = withinTolerance(t.actual, t.reference, 0.2);
  check(t.within20pct, `${t.name}=${t.actual} 相对参考 ${t.reference} 误差超过两成`, t);
}

// 白名单修复必须真的挡住共享前缀内部接口，且事故口径确实误放
const internalPathRow = c2.incidentLegacyPrefix.rows.find((r) => r.path === c2.sharedPrefixPair[1].path);
check(internalPathRow && internalPathRow.fp === true, '事故前缀口径应把共享前缀内部接口判为例外（复现事故）', internalPathRow);
check(c2.fixedExact.falseAllowedPaths.length === 0, '精确白名单不应误放任何非回调路径', c2.fixedExact.falseAllowedPaths);
const pairInternal = c2.sharedPrefixPair[1];
check(pairInternal.exact === false && pairInternal.legacyPrefix === true, '共享前缀对：精确匹配不放行内部接口，前缀匹配放行', pairInternal);

// 缺失来源：不得有误放、不得误拦老客户端
check(c3.falseRescues === 0, '无 Origin 分支存在不该放行却放行的用例', c3.cases);
check(c3.falseBlocks === 0, '无 Origin 分支误拦了应有佐证的正常客户端', c3.cases);
check(c3.rescuedWithCustomHeader === 3, `应救回 3 个带佐证的老客户端，实际 ${c3.rescuedWithCustomHeader}`);

// ---------------------------------------------------------------------------
// 3) 令牌方案对照：攻击矩阵实测 + 排序选同步令牌
// ---------------------------------------------------------------------------
check(scheme.chosen === 'synchronizer-token', `方案排序首选应为 synchronizer-token，实际 ${scheme.chosen}`, scheme.ranking);
check(scheme.ranking[0] === 'synchronizer-token' && scheme.ranking[1] === 'double-submit', '排序应为 安全降序/存储升序', scheme.ranking);
check(scheme.attackBlocks.synchronizer === scheme.matrix.length, '同步令牌应挡住攻击矩阵全部用例', scheme.matrix);
check(scheme.attackBlocks['double-submit'] < scheme.matrix.length, '双提交应在 cookie 注入/旧令牌重放攻击上失效', scheme.matrix);
const syncStorage = scheme.schemes.find((s) => s.key === 'synchronizer-token').serverStorageBytes;
const dsStorage = scheme.schemes.find((s) => s.key === 'double-submit').serverStorageBytes;
check(syncStorage > dsStorage && syncStorage === 640000, `同步令牌存储成本计算异常：${syncStorage}`);

// ---------------------------------------------------------------------------
// 4) 真实 HTTP 重放两轮
// ---------------------------------------------------------------------------
const httpReplay = await runHttpReplay(report.stream, { rounds: 2 });
check(httpReplay.identical, '真实 HTTP 同一串请求重放两轮结果不一致', httpReplay.roundsDetail);
check(httpReplay.matchesPure, 'HTTP 守卫结果与纯函数决策不一致', httpReplay.roundsDetail[0]);

// ---------------------------------------------------------------------------
// 汇总落盘
// ---------------------------------------------------------------------------
const result = {
  generatedAt: new Date().toISOString(),
  scenario: 'mini-serve-lab csrf：来源分流 / 精确白名单 / 缺失来源佐证 / 令牌方案选型',
  node: process.version,
  constants: report.constants,
  streamSize: report.stream.length,
  expectedAllowCount,
  actualAllowCount,
  replay: {
    pureRuns: replay.runs,
    pureIdentical: replay.identical,
    httpRounds: httpReplay.rounds,
    httpIdentical: httpReplay.identical,
    httpMatchesPure: httpReplay.matchesPure,
  },
  uaInvariant,
  toleranceChecks,
  conclusions: {
    c1_routingBasis: {
      basisCode: c1.basisCode,
      basisKey: c1.basisKey,
      rule: c1.rule,
      routeConformancePct: c1.routeConformancePct,
      routedCorrect: c1.routedCorrect,
      streamSize: c1.streamSize,
      channelCounts: c1.channelCounts,
      decisionCodeCounts: c1.decisionCodeCounts,
    },
    c2_whitelistPrecision: {
      headline: c2.headline,
      fixedExact: {
        matcher: c2.fixedExact.matcher, config: c2.fixedExact.config,
        precisionPct: c2.fixedExact.precisionPct, recallPct: c2.fixedExact.recallPct,
        tp: c2.fixedExact.tp, fp: c2.fixedExact.fp, fn: c2.fixedExact.fn,
        falseAllowedPaths: c2.fixedExact.falseAllowedPaths,
      },
      incidentLegacyPrefix: {
        matcher: c2.incidentLegacyPrefix.matcher, config: c2.incidentLegacyPrefix.config,
        precisionPct: c2.incidentLegacyPrefix.precisionPct, recallPct: c2.incidentLegacyPrefix.recallPct,
        tp: c2.incidentLegacyPrefix.tp, fp: c2.incidentLegacyPrefix.fp,
        falseAllowedPaths: c2.incidentLegacyPrefix.falseAllowedPaths,
      },
      naiveStartsWith: {
        matcher: c2.naiveStartsWith.matcher,
        precisionPct: c2.naiveStartsWith.precisionPct,
        falseAllowedPaths: c2.naiveStartsWith.falseAllowedPaths,
      },
      sharedPrefixPair: c2.sharedPrefixPair,
      pathAudit: c2.pathAudit,
    },
    c3_missingOriginDecision: {
      rule: c3.rule,
      total: c3.total,
      correct: c3.correct,
      correctPct: c3.correctPct,
      rescuedWithCustomHeader: c3.rescuedWithCustomHeader,
      denied: c3.denied,
      falseRescues: c3.falseRescues,
      falseBlocks: c3.falseBlocks,
      cases: c3.cases,
    },
    schemeComparison: {
      axes: scheme.axes,
      chosen: scheme.chosen,
      ranking: scheme.ranking,
      storageNote: scheme.storageNote,
      attackMatrix: scheme.matrix,
      attackBlocks: scheme.attackBlocks,
      schemes: scheme.schemes.map((s) => ({
        key: s.key, label: s.label, securityScore: s.securityScore,
        securityChecks: s.securityChecks, serverStorageBytes: s.serverStorageBytes,
        attackBlocked: s.attackBlocked, attackTotal: s.attackTotal,
      })),
    },
  },
  perCase,
  httpRound1: httpReplay.roundsDetail[0],
  failures,
  ok: failures.length === 0,
};
writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

// ---------------------------------------------------------------------------
// 控制台报告
// ---------------------------------------------------------------------------
const line = '─'.repeat(80);
console.log(line);
console.log('CSRF 三结论定量核验（node csrf/verify.mjs）');
console.log(line);
console.log(`[1] 分流依据：${c1.basisKey}（code=${c1.basisCode}）——防护方式由请求发起方决定，UA 不参与`);
console.log(`    混合流 ${c1.streamSize} 条，逐条期望符合 ${c1.routedCorrect}/${c1.streamSize} = ${c1.routeConformancePct}%；UA 换皮决策不变=${c1.uaInvariant}`);
console.log(`    通道分布：${JSON.stringify(c1.channelCounts)}`);
console.log(`[2] 白名单精度：精确完整路径 precision=${c2.fixedExact.precisionPct}% recall=${c2.fixedExact.recallPct}%（误放 ${c2.fixedExact.fp}）`);
console.log(`    事故前缀口径 precision=${c2.incidentLegacyPrefix.precisionPct}%，误放：${c2.incidentLegacyPrefix.falseAllowedPaths.join(', ') || '无'}`);
console.log(`    朴素 startsWith precision=${c2.naiveStartsWith.precisionPct}%，误放：${c2.naiveStartsWith.falseAllowedPaths.join(', ') || '无'}`);
console.log(`[3] 缺失来源判定：${c3.correct}/${c3.total} 正确 = ${c3.correctPct}%；自定义头佐证救回 ${c3.rescuedWithCustomHeader}，拒绝 ${c3.denied}，误放 ${c3.falseRescues}，误拦 ${c3.falseBlocks}`);
console.log('[4] 令牌方案对照（安全性降序、存储成本升序）：');
for (const s of scheme.schemes) {
  console.log(`    - ${s.key.padEnd(20)} 安全分=${String(s.securityScore).padStart(3)} 服务端存储=${String(s.serverStorageBytes).padStart(7)}B 攻击挡住=${s.attackBlocked}/${s.attackTotal}`);
}
console.log(`    排序：${scheme.ranking.join(' > ')} => 选用 ${scheme.chosen}`);
console.log(`    ${scheme.storageNote}`);
console.log(line);
console.log(`重放不变量：纯函数 3 轮一致=${replay.identical}；真实 HTTP 2 轮一致=${httpReplay.identical}；HTTP 与纯函数一致=${httpReplay.matchesPure}`);
console.log(`两成容差检查：${toleranceChecks.map((t) => `${t.name} 误差 ${(t.relError * 100).toFixed(1)}% ${t.within20pct ? 'OK' : 'FAIL'}`).join('；')}`);
console.log(`结果已写入 ${path.relative(process.cwd(), outFile)}`);
if (failures.length > 0) {
  console.error(`VERIFY FAILED：${failures.length} 项检查未通过`);
  for (const f of failures) console.error(' -', f.label, f.detail ? JSON.stringify(f.detail).slice(0, 500) : '');
  process.exit(1);
}
console.log('VERIFY OK：三个结论、方案选型与重放一致性全部通过');
