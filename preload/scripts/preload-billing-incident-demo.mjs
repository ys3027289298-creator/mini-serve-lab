#!/usr/bin/env node
// 386 元境外流量账单事故复盘 + 修复方案可复现实验
// 复现：node preload/scripts/preload-billing-incident-demo.mjs
// 产物：
//   artifacts/preload-billing-incident.json        全量实验数字与不变量
//   preload/config/preload-manifest.config.json    清单生成结果（配置表载荷，结构同线上）
//   preload/config/preload-manifest-config.sql     配置表 DDL + 生效行 INSERT
// 全部数字由本脚本对固定数据集实跑得出；脚本在任一不变量失败时以非零码退出。

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MB,
  PLATFORM,
  DEFAULT_MIN_SAMPLES,
  DEFAULT_WIDTH_THRESHOLD_BYTES,
  selectPreloadManifest,
  buildManifestConfig,
  manifestConfigRows,
  renderManifestConfigSql,
  resolveNetworkBilling,
  planPreload,
  legacyAndroidPreloadGate,
  buildWindowTimeline,
  manifestBenefit,
  breakEvenTimeValueCnyPerHour,
  downloadWaitMs,
} from "../src/preload.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const artifactDir = join(root, "artifacts");
const configDir = join(root, "preload", "config");
const reportPath = join(artifactDir, "preload-billing-incident.json");
const configPath = join(configDir, "preload-manifest.config.json");
const sqlPath = join(configDir, "preload-manifest-config.sql");

mkdirSync(artifactDir, { recursive: true });
mkdirSync(configDir, { recursive: true });

// ---------------- 事故叙述中的确定事实（复现口径） ----------------
const BILL_CNY = 386; // 账单金额（元）
const BILL_LARGEST_BYTES = 312 * MB; // 最大那一笔 312MB
const WINDOW_START_SEC = 3; // 时间戳集中在打开应用后第 3 秒
const WINDOW_END_SEC = 11; // 到第 11 秒，共 8 秒
const HOME_BYTES = 1.8 * MB; // 首页本身资源不到 2MB，取 1.8MB 为固定复现样本
const PRICE_CNY_PER_BYTE = BILL_CNY / BILL_LARGEST_BYTES; // 账单隐含境外漫游单价
const PRICE_CNY_PER_MB = BILL_CNY / 312;
const WEAK_LINK_BPS = 1_000_000 / 8; // 弱网 1Mbps = 125KB/s（首跳体感代价口径）
const STRONG_LINK_BPS = 10_000_000 / 8; // 强网 10Mbps
const TIME_VALUE_CNY_PER_HOUR = 30; // 保守的用户时间估值（元/小时）

// 固定数据集：首页能按页面关系跳到的全部二级页（旧清单全量列入），
// 外加埋点聚合的首跳样本。前两页是首屏高概率轻量页；重页面首跳概率很低
// （它们由底部 Tab / 信息流等其它表面到达，不是打开首页后的第一跳）；
// 最后一个新活动页只有 12 个样本。
const PAGES = [
  { id: "msg-center", path: "/messages", title: "消息中心", bytes: 0.62 * MB, samples: 5000, hops: 2300 },
  { id: "order-list", path: "/orders", title: "我的订单", bytes: 0.58 * MB, samples: 5000, hops: 2000 },
  { id: "video-feed", path: "/video", title: "短视频流", bytes: 93.0 * MB, samples: 5000, hops: 5 },
  { id: "live-room", path: "/live", title: "直播间", bytes: 78.0 * MB, samples: 5000, hops: 4 },
  { id: "mall-home", path: "/mall", title: "商城首页", bytes: 56.0 * MB, samples: 5000, hops: 10 },
  { id: "map-nearby", path: "/map/nearby", title: "附近地图", bytes: 42.0 * MB, samples: 5000, hops: 10 },
  { id: "coupon-center", path: "/coupons", title: "领券中心", bytes: 13.0 * MB, samples: 5000, hops: 30 },
  { id: "news-detail", path: "/news/:id", title: "资讯详情", bytes: 10.0 * MB, samples: 5000, hops: 40 },
  { id: "user-profile", path: "/profile", title: "个人主页", bytes: 6.8 * MB, samples: 5000, hops: 60 },
  { id: "search-results", path: "/search", title: "搜索结果", bytes: 4.4 * MB, samples: 5000, hops: 100 },
  { id: "settings", path: "/settings", title: "设置", bytes: 2.3 * MB, samples: 5000, hops: 140 },
  { id: "about", path: "/about", title: "关于", bytes: 1.5 * MB, samples: 5000, hops: 290 },
  { id: "new-campaign-x", path: "/campaign-x", title: "新活动页(样本不足)", bytes: 2.0 * MB, samples: 12, hops: 2 },
];

const invariants = [];
function check(name, cond, detail = null) {
  invariants.push({ name, pass: Boolean(cond), detail });
  if (!cond) throw new Error(`不变量失败: ${name} ${detail ?? ""}`);
}
const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 1e4) / 1e4;
const mb = (bytes) => round4(bytes / MB);

const report = {
  meta: {
    generatedAt: new Date().toISOString(),
    scenario: "386元境外流量账单：全量预加载 + 三端计费判断缺失 → 统一门禁 + 概率×字节清单收窄",
    reproduceCommand: "node preload/scripts/preload-billing-incident-demo.mjs",
    node: process.version,
    determinism: "固定数据集、无随机数；重跑仅 generatedAt 变化，所有计数不变",
  },
  incident: {
    billCny: BILL_CNY,
    largestTransferBytes: BILL_LARGEST_BYTES,
    largestTransferMb: 312,
    windowStartSec: WINDOW_START_SEC,
    windowEndSec: WINDOW_END_SEC,
    windowSeconds: WINDOW_END_SEC - WINDOW_START_SEC,
    homeBytes: HOME_BYTES,
    homeMb: mb(HOME_BYTES),
    impliedPriceCnyPerMb: round4(PRICE_CNY_PER_MB),
    impliedPriceCnyPerByte: PRICE_CNY_PER_BYTE.toExponential(6),
    narrative: "8秒内用户只点开首页；首页资源<2MB，其余约310MB为按页面关系全量列入的预加载",
  },
};

// ---------------- 1. 事故原样复现：旧清单全量 + 安卓旧门禁空转 ----------------
const oldManifestBytes = PAGES.reduce((s, p) => s + p.bytes, 0);
const oldWindowBytes = HOME_BYTES + oldManifestBytes;
check("旧清单合计 310.2MB", oldManifestBytes === 310.2 * MB, `实际 ${mb(oldManifestBytes)}MB`);
check("旧8秒窗口合计 312MB（=最大那一笔）", oldWindowBytes === BILL_LARGEST_BYTES, `实际 ${mb(oldWindowBytes)}MB`);
check("312MB × 隐含单价 = 386元账单", Math.abs(oldWindowBytes * PRICE_CNY_PER_BYTE - BILL_CNY) < 1e-6);

const legacyGate = legacyAndroidPreloadGate();
const oldTimeline = buildWindowTimeline({ homeBytes: HOME_BYTES, pages: PAGES, startSec: WINDOW_START_SEC, endSec: WINDOW_END_SEC });
check("旧时间线全部落在第3~11秒", oldTimeline.records.every((r) => r.atSec >= 3 && r.atSec <= 11));
check("旧安卓门禁永远放行且未强制限制", legacyGate.allow === true && legacyGate.enforced === false);

report.legacyReplay = {
  gate: legacyGate,
  manifestStrategy: "graph_full：首页能跳到的二级页全部列入，不看计费网络、不看概率",
  pageCount: PAGES.length,
  manifestBytes: oldManifestBytes,
  manifestMb: mb(oldManifestBytes),
  timeline: {
    startSec: oldTimeline.startSec,
    endSec: oldTimeline.endSec,
    records: oldTimeline.records.map((r) => ({ atSec: r.atSec, kind: r.kind, id: r.id, mb: mb(r.bytes) })),
    bySecondMb: oldTimeline.bySecond.map((x) => ({ sec: x.sec, mb: mb(x.bytes) })),
  },
  windowBytes: oldWindowBytes,
  windowMb: mb(oldWindowBytes),
  billCnyAtImpliedPrice: round2(oldWindowBytes * PRICE_CNY_PER_BYTE),
};

// ---------------- 2. 概率 × 字节宽度裁切 ----------------
const selection = selectPreloadManifest(PAGES, { minSamples: DEFAULT_MIN_SAMPLES, threshold: DEFAULT_WIDTH_THRESHOLD_BYTES });

check("收窄后恰好留下 2 个页面", selection.count === 2, `实际 ${selection.count}`);
check("留下的是 msg-center / order-list", selection.included.map((p) => p.id).join(",") === "msg-center,order-list");
check("收窄清单字节 = 1.2MB", selection.totalBytes === 1.2 * MB, `实际 ${mb(selection.totalBytes)}MB`);
check("新8秒窗口 = 首页1.8MB + 清单1.2MB = 3MB", HOME_BYTES + selection.totalBytes === 3 * MB);
check("新活动页被样本规则剔除", selection.excluded.find((e) => e.id === "new-campaign-x")?.reason === "insufficient_samples");
check("10个重/长尾页全部因宽度不足剔除", selection.excluded.filter((e) => e.reason === "below_width_threshold").length === 10);
const coveredHops = selection.included.reduce((s, p) => s + p.hops, 0);
check("收窄清单覆盖 86% 首跳会话（4300/5000）", coveredHops === 4300);

report.dataset = PAGES.map((p) => {
  const rate = p.hops / p.samples;
  const score = p.bytes * rate;
  const decision = selection.included.find((x) => x.id === p.id) ? "included" : "excluded";
  const excl = selection.excluded.find((e) => e.id === p.id);
  return {
    id: p.id, title: p.title, path: p.path,
    bytesMb: mb(p.bytes), samples: p.samples, hops: p.hops,
    firstHopProbability: round4(rate),
    widthScoreBytes: Math.round(score),
    widthScoreMb: round4(score / MB),
    decision,
    rejectReason: excl?.reason ?? null,
  };
});
report.selection = {
  minSamples: selection.minSamples,
  thresholdBytes: selection.threshold,
  thresholdMb: round4(selection.threshold / MB),
  formula: "widthScore = firstHopProbability * pageBytes；widthScore > threshold 才留；samples < minSamples 直接剔",
  included: selection.included.map((p) => ({
    id: p.id, path: p.path, bytesMb: mb(p.bytes), probability: p.probability,
    widthScoreMb: round4(p.expectedBytes / MB), rank: p.rank, priority: p.priority,
  })),
  excluded: selection.excluded.map((e) => ({ id: e.id, reason: e.reason, probability: e.probability != null ? round4(e.probability) : null, widthScoreMb: e.expectedBytes ? round4(e.expectedBytes / MB) : null, samples: e.samples })),
  totalBytesMb: mb(selection.totalBytes),
  firstHopCoverage: { coveredHops, totalSessions: 5000, ratio: round4(coveredHops / 5000) },
};

// 阈值扫描：说明阈值是宽度的唯一旋钮，150_000 对应“一两个首屏页面 + 3MB”
const thresholdSweep = [50_000, 100_000, 150_000, 200_000, 500_000].map((threshold) => {
  const r = selectPreloadManifest(PAGES, { minSamples: 200, threshold });
  return {
    thresholdBytes: threshold,
    thresholdMb: round4(threshold / MB),
    includedCount: r.count,
    includedIds: r.included.map((p) => p.id),
    totalManifestMb: mb(r.totalBytes),
    windowWithHomeMb: mb(HOME_BYTES + r.totalBytes),
  };
});
report.thresholdSweep = thresholdSweep;
check("阈值扫描在 150k 处得到 2 页/3MB 窗口", thresholdSweep.find((t) => t.thresholdBytes === 150_000).includedCount === 2);

// ---------------- 3. 三端统一门禁回放 ----------------
const PLATFORM_CASES = [
  { key: "android-roaming-metered", label: "安卓·境外漫游", ctx: { platform: PLATFORM.ANDROID, metered: true }, expectAllow: false, expectReason: "metered" },
  { key: "android-wifi", label: "安卓·Wi-Fi", ctx: { platform: PLATFORM.ANDROID, metered: false }, expectAllow: true, expectReason: "confirmed_unmetered" },
  { key: "ios-cellular-roaming", label: "iOS·蜂窝境外漫游", ctx: { platform: PLATFORM.IOS, type: "cellular" }, expectAllow: false, expectReason: "metered_inferred" },
  { key: "ios-wifi", label: "iOS·Wi-Fi", ctx: { platform: PLATFORM.IOS, type: "wifi" }, expectAllow: true, expectReason: "inferred_unmetered" },
  { key: "web-browser", label: "浏览器（无计费信息）", ctx: { platform: PLATFORM.WEB }, expectAllow: false, expectReason: "unknown_billing" },
];

report.platformReplay = PLATFORM_CASES.map((c) => {
  const classification = resolveNetworkBilling(c.ctx);
  const plan = planPreload(c.ctx, PAGES);
  const windowBytes = HOME_BYTES + plan.preloadBytes;
  check(`${c.key} 门禁决策符合预期`, plan.allowed === c.expectAllow && plan.reason === c.expectReason,
    `got allow=${plan.allowed} reason=${plan.reason}`);
  return {
    case: c.key, label: c.label,
    input: c.ctx,
    classification: { status: classification.status, basis: classification.basis, evidence: classification.evidence },
    gateAllow: plan.allowed,
    gateReason: plan.reason,
    manifestPages: plan.fetches.map((f) => f.id),
    preloadBytes: plan.preloadBytes,
    preloadMb: mb(plan.preloadBytes),
    windowWithHomeBytes: windowBytes,
    windowWithHomeMb: mb(windowBytes),
    atRoamingPriceCny: round2(windowBytes * PRICE_CNY_PER_BYTE),
  };
});

// 同一计费网络（境外漫游）三端在新门禁下都不再发起预取
const meteredCases = report.platformReplay.filter((c) => c.case.endsWith("metered") || c.case.includes("cellular") || c.case === "web-browser");
check("计费/未知三端上下文全部零预取", meteredCases.every((c) => c.preloadBytes === 0 && c.gateAllow === false));

// ---------------- 4. 配置表落地（结构同线上） ----------------
const config = buildManifestConfig({
  sourcePage: "home",
  home: { id: "home", path: "/", bytes: HOME_BYTES },
  selection,
  generatedAt: new Date().toISOString(),
});
const rows = manifestConfigRows(config);
const sql = renderManifestConfigSql(config);
writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
writeFileSync(sqlPath, sql, "utf8");
writeFileSync(join(artifactDir, "preload-manifest.config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
check("配置表载荷含 2 条生效行", rows.length === 2);
check("配置 SQL 含建表与两条插入", sql.includes("CREATE TABLE") && (sql.match(/msg-center|order-list/g) || []).length >= 2);
report.configLanding = {
  configJsonPath: "preload/config/preload-manifest.config.json",
  configSqlPath: "preload/config/preload-manifest-config.sql",
  artifactCopyPath: "artifacts/preload-manifest.config.json",
  schema: config.schema,
  table: "preload_manifest_config",
  includedRows: rows.length,
  configKeys: Object.keys(config),
  rowColumns: Object.keys(rows[0]),
};

// ---------------- 5. 收益差值经济学 ----------------
const oldEconWeak = manifestBenefit(PAGES, { throughputBps: WEAK_LINK_BPS, timeValueCnyPerHour: TIME_VALUE_CNY_PER_HOUR, priceCnyPerByte: PRICE_CNY_PER_BYTE });
const oldEconStrong = manifestBenefit(PAGES, { throughputBps: STRONG_LINK_BPS, timeValueCnyPerHour: TIME_VALUE_CNY_PER_HOUR, priceCnyPerByte: PRICE_CNY_PER_BYTE });
const narrowMetered = manifestBenefit(selection.included, { throughputBps: WEAK_LINK_BPS, timeValueCnyPerHour: TIME_VALUE_CNY_PER_HOUR, priceCnyPerByte: PRICE_CNY_PER_BYTE });
const narrowFree = manifestBenefit(selection.included, { throughputBps: WEAK_LINK_BPS, timeValueCnyPerHour: TIME_VALUE_CNY_PER_HOUR, priceCnyPerByte: 0 });
const breakEvenOld = breakEvenTimeValueCnyPerHour({ trafficCostCny: oldEconWeak.totalTrafficCostCny, expectedWaitSavedMs: oldEconWeak.totalExpectedWaitSavedMs });
const breakEvenNarrow = breakEvenTimeValueCnyPerHour({ trafficCostCny: narrowMetered.totalTrafficCostCny, expectedWaitSavedMs: narrowMetered.totalExpectedWaitSavedMs });

check("旧全量清单在计费网络下净收益为负", oldEconWeak.netCny < 0, `net=${oldEconWeak.netCny}`);
check("旧全量流量成本约 383.8 元", Math.abs(oldEconWeak.totalTrafficCostCny - 383.77) < 0.1, `cost=${oldEconWeak.totalTrafficCostCny}`);
check("收窄清单在漫游单价下净收益仍为负（所以计费网络要硬拦）", narrowMetered.netCny < 0);
check("收窄清单在不计费网络下净收益为正", narrowFree.netCny > 0);
check("旧清单转正所需时间单价远超现实（>10万元/小时）", breakEvenOld > 100_000, `breakeven=${round2(breakEvenOld)}`);

report.economics = {
  assumptions: {
    timeValueCnyPerHour: TIME_VALUE_CNY_PER_HOUR,
    weakLinkBps: WEAK_LINK_BPS,
    weakLinkMbps: 1,
    strongLinkBps: STRONG_LINK_BPS,
    strongLinkMbps: 10,
    roamingPriceCnyPerMb: round4(PRICE_CNY_PER_MB),
  },
  oldFullManifestWeak: {
    preloadMb: mb(oldEconWeak.totalBytes),
    trafficCostCny: round2(oldEconWeak.totalTrafficCostCny),
    expectedWaitSavedSec: round2(oldEconWeak.totalExpectedWaitSavedMs / 1000),
    waitValueCny: round4(oldEconWeak.totalWaitValueCny),
    netCny: round2(oldEconWeak.netCny),
    verdict: oldEconWeak.verdict,
    breakEvenTimeValueCnyPerHour: round2(breakEvenOld),
  },
  oldFullManifestStrong: {
    expectedWaitSavedSec: round2(oldEconStrong.totalExpectedWaitSavedMs / 1000),
    waitValueCny: round4(oldEconStrong.totalWaitValueCny),
    netCny: round2(oldEconStrong.netCny),
  },
  narrowedMeteredRoaming: {
    preloadMb: mb(narrowMetered.totalBytes),
    trafficCostCny: round4(narrowMetered.totalTrafficCostCny),
    expectedWaitSavedSec: round2(narrowMetered.totalExpectedWaitSavedMs / 1000),
    waitValueCny: round4(narrowMetered.totalWaitValueCny),
    netCny: round4(narrowMetered.netCny),
    breakEvenTimeValueCnyPerHour: round2(breakEvenNarrow),
  },
  narrowedUnmeteredWifi: {
    trafficCostCny: 0,
    expectedWaitSavedSec: round2(narrowFree.totalExpectedWaitSavedMs / 1000),
    waitValueCny: round4(narrowFree.totalWaitValueCny),
    netCny: round4(narrowFree.netCny),
  },
  note: "收益=期望省下的首跳等待×时间单价；成本=预取字节×流量单价（发起即付，与是否被用到无关）。计费网络下成本确定、等待收益按概率兑现且有界，差值必然为负。",
};

// ---------------- 6. 三策略对照：全量快但贵 / 收窄折中 / 按需省但慢 ----------------
const allCoveredHops = 4989; // 5000 个首页会话中 4989 个产生了首跳（11 个无首跳）
const narrowedCoveredHops = coveredHops;
const waitSecFor = (bytes, bps) => downloadWaitMs(bytes, bps) / 1000;
const strategyComparison = [
  {
    strategy: "full_graph 全量预取（事故旧策略）",
    preloadMb: mb(oldManifestBytes),
    instantFirstHopSessions: allCoveredHops,
    firstHopCoverageRatio: round4(allCoveredHops / 5000),
    expectedWeakNetWaitSavedSec: round2(PAGES.reduce((s, p) => s + (p.hops / p.samples) * waitSecFor(p.bytes, WEAK_LINK_BPS), 0)),
    meteredRoamingCostCny: round2(oldWindowBytes * PRICE_CNY_PER_BYTE),
    tradeoff: "所有首跳都即时，但 8 秒拉 312MB、账单 386 元",
  },
  {
    strategy: "probability_width 概率×字节收窄（修复后，确定不计费才放行）",
    preloadMb: mb(selection.totalBytes),
    instantFirstHopSessions: narrowedCoveredHops,
    firstHopCoverageRatio: round4(narrowedCoveredHops / 5000),
    expectedWeakNetWaitSavedSec: round2(selection.included.reduce((s, p) => s + p.probability * waitSecFor(p.bytes, WEAK_LINK_BPS), 0)),
    meteredRoamingCostCnyIfGateOff: round4(selection.totalBytes * PRICE_CNY_PER_BYTE),
    meteredRoamingCostCnyWithGate: 0,
    tradeoff: "86% 首跳即时，清单仅 1.2MB；计费网络被门禁硬拦，实际预取为 0",
  },
  {
    strategy: "on_demand 完全按需（不预取）",
    preloadMb: 0,
    instantFirstHopSessions: 0,
    firstHopCoverageRatio: 0,
    expectedWeakNetWaitSavedSec: 0,
    // 按需时用户在弱网下实际承担的首跳下载等待期望（与全量预取能省下的量相同）
    expectedWeakFirstHopWaitOnDemandSec: round2(PAGES.reduce((s, p) => s + (p.hops / p.samples) * waitSecFor(p.bytes, WEAK_LINK_BPS), 0)),
    meteredRoamingCostCny: 0,
    tradeoff: "零预取流量，但每次首跳都要现拉，弱网下体感明显变慢",
  },
];
report.strategyComparison = strategyComparison;

// 被收掉的页面若用户真的首跳，弱网下的单页下载等待（“代价是首跳体感慢一点，弱网能感觉到”）
report.weakNetOnDemandWaitForExcluded = selection.excluded
  .filter((e) => e.reason === "below_width_threshold")
  .map((e) => {
    const page = PAGES.find((p) => p.id === e.id);
    return { id: e.id, bytesMb: mb(page.bytes), weakLinkDownloadSec: round2(waitSecFor(page.bytes, WEAK_LINK_BPS)) };
  })
  .sort((a, b) => b.weakLinkDownloadSec - a.weakLinkDownloadSec)
  .slice(0, 5);

// ---------------- 7. 账单重来一次的结论数字 ----------------
const newWindowBytes = HOME_BYTES + selection.totalBytes;
report.reconstruction = {
  oldWindowMb: mb(oldWindowBytes),
  newWindowMb: mb(newWindowBytes),
  reductionFactor: round2(oldWindowBytes / newWindowBytes),
  savedBytesMb: mb(oldWindowBytes - newWindowBytes),
  oldBillCny: BILL_CNY,
  newWindowAtRoamingPriceCny: round2(newWindowBytes * PRICE_CNY_PER_BYTE),
  meteredGateReplayWindowMb: mb(HOME_BYTES), // 同一计费网络上门禁拦掉全部预取，只剩首页
  meteredGateReplayCostCny: round2(HOME_BYTES * PRICE_CNY_PER_BYTE),
  conclusion:
    "同样的 8 秒：旧管线 312.0MB / 386 元；修复后收窄清单窗口 3.0MB（104 分之一）。" +
    "若仍在原境外计费网络，统一门禁在分类阶段即拦截，预取 0 字节，8 秒只剩首页 1.8MB。" +
    "代价是被收窄页面的首跳改为按需加载，弱网下可感知；与 386 元相比取舍明确。",
};

// ---------------- 8. 不变量汇总 + 写报告 ----------------
report.invariants = invariants;
report.invariantSummary = { total: invariants.length, passed: invariants.filter((i) => i.pass).length, failed: invariants.filter((i) => !i.pass).length };

writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

console.log("=== preload billing incident demo ===");
console.log(`旧 8 秒窗口: ${mb(oldWindowBytes)} MB（清单 ${mb(oldManifestBytes)} + 首页 ${mb(HOME_BYTES)}），隐含单价 ${round4(PRICE_CNY_PER_MB)} 元/MB -> ${BILL_CNY} 元`);
console.log(`收窄清单: ${selection.count} 页 [${selection.included.map((p) => p.id).join(", ")}]，${mb(selection.totalBytes)} MB；新窗口 ${mb(newWindowBytes)} MB（${round2(oldWindowBytes / newWindowBytes)}x 缩减）`);
console.log("三端门禁回放:");
for (const c of report.platformReplay) {
  console.log(`  - ${c.label.padEnd(22)} -> allow=${String(c.gateAllow).padEnd(5)} reason=${c.gateReason.padEnd(28)} window=${c.windowWithHomeMb}MB`);
}
console.log(`旧全量计费网络净收益: ${round2(oldEconWeak.netCny)} 元；转正时间单价门槛: ${round2(breakEvenOld)} 元/小时`);
console.log(`配置表 -> ${configPath.replace(root + "/", "")}`);
console.log(`配置 SQL -> ${sqlPath.replace(root + "/", "")}`);
console.log(`报告 -> ${reportPath.replace(root + "/", "")}`);
console.log(`不变量 ${report.invariantSummary.passed}/${report.invariantSummary.total} 通过`);
if (report.invariantSummary.failed > 0) process.exit(1);
