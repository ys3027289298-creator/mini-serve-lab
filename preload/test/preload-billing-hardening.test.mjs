
// 386 元境外流量账单事故的回归防线：
// 统一三端计费判断 / fail-closed 门禁 / 概率×字节宽度裁切 / 最小样本 /
// 配置表结构 / 收益差值 / 8 秒窗口 / 端到端编排与事故数字。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hints,
  dedupe,
  schedule,
  shouldStop,
  PLATFORM,
  BILLING,
  BASIS,
  classifyAndroidNetwork,
  classifyIosNetwork,
  classifyWebNetwork,
  resolveNetworkBilling,
  preloadNetworkGate,
  decidePreload,
  legacyAndroidPreloadGate,
  detectPlatformFromUserAgent,
  firstHopRate,
  firstHopTable,
  selectPreloadManifest,
  buildManifestConfig,
  manifestConfigRows,
  renderManifestConfigSql,
  PRELOAD_MANIFEST_TABLE_DDL,
  downloadWaitMs,
  prefetchBenefit,
  manifestBenefit,
  breakEvenTimeValueCnyPerHour,
  buildWindowTimeline,
  planPreload,
  executePreloadPlan,
  DEFAULT_MIN_SAMPLES,
  DEFAULT_WIDTH_THRESHOLD_BYTES,
} from '../src/preload.mjs';

// 事故固定数据集：首页 1.8MB；按页面关系全量列入的 13 个二级页合计 310.2MB；
// 埋点样本 5000 个首页会话（新活动页只有 12 个独立样本）。
const HOME_BYTES = 1_800_000;
const INCIDENT_PAGES = [
  { id: 'msg-center', path: '/messages', bytes: 620_000, samples: 5000, hops: 2300 }, // p=.46  score=285200
  { id: 'order-list', path: '/orders', bytes: 580_000, samples: 5000, hops: 2000 }, // p=.40  score=232000
  { id: 'video-feed', path: '/video', bytes: 93_000_000, samples: 5000, hops: 5 }, // p=.001  score=93000
  { id: 'live-room', path: '/live', bytes: 78_000_000, samples: 5000, hops: 4 }, // p=.0008 score=62400
  { id: 'mall-home', path: '/mall', bytes: 56_000_000, samples: 5000, hops: 10 }, // p=.002  score=112000
  { id: 'map-nearby', path: '/map', bytes: 42_000_000, samples: 5000, hops: 10 }, // p=.002  score=84000
  { id: 'coupon-center', path: '/coupon', bytes: 13_000_000, samples: 5000, hops: 30 }, // p=.006  score=78000
  { id: 'news-detail', path: '/news', bytes: 10_000_000, samples: 5000, hops: 40 }, // p=.008  score=80000
  { id: 'user-profile', path: '/profile', bytes: 6_800_000, samples: 5000, hops: 60 }, // p=.012  score=81600
  { id: 'search-results', path: '/search', bytes: 4_400_000, samples: 5000, hops: 100 }, // p=.02   score=88000
  { id: 'settings', path: '/settings', bytes: 2_300_000, samples: 5000, hops: 140 }, // p=.028  score=64400
  { id: 'about', path: '/about', bytes: 1_500_000, samples: 5000, hops: 290 }, // p=.058  score=87000
  { id: 'new-campaign-x', path: '/campaign-x', bytes: 2_000_000, samples: 12, hops: 2 }, // 样本不足
];
const OLD_MANIFEST_BYTES = INCIDENT_PAGES.reduce((s, p) => s + p.bytes, 0); // 310_200_000

// ---------------- 原有 API 向后兼容 ----------------

test('原有 hints/dedupe/schedule/shouldStop 导出与行为不变', () => {
  assert.equal(hints([{ href: '/a.js' }], { base: 'https://a.com' })[0].href, 'https://a.com/a.js');
  assert.equal(dedupe([{ href: '/a', as: 'script' }, { href: '/a', as: 'script' }]).length, 1);
  const s = schedule([{ priority: 'high' }, { priority: 'high' }, { priority: 'high' }], { highMax: 2 });
  assert.equal(s.high.length, 2);
  assert.equal(s.downgraded, 1);
  assert.equal(shouldStop({ metered: true }).reason, 'metered');
  assert.equal(shouldStop({ hidden: true }).reason, 'hidden');
  assert.deepEqual(shouldStop({}), { stop: false });
});

// ---------------- 安卓：明确计费标志 ----------------

test('安卓 isActiveNetworkMetered=true 判为计费（explicit）', () => {
  const c = classifyAndroidNetwork({ platform: 'android', metered: true });
  assert.equal(c.status, BILLING.METERED);
  assert.equal(c.basis, BASIS.EXPLICIT);
  assert.equal(c.platform, PLATFORM.ANDROID);
});

test('安卓 isActiveNetworkMetered=false 判为不计费（explicit）', () => {
  const c = classifyAndroidNetwork({ isActiveNetworkMetered: false });
  assert.equal(c.status, BILLING.UNMETERED);
  assert.equal(c.basis, BASIS.EXPLICIT);
});

test('安卓 NET_CAPABILITY_NOT_METERED 能力位判为不计费', () => {
  const c = classifyAndroidNetwork({ capabilities: ['NET_CAPABILITY_INTERNET', 'NET_CAPABILITY_NOT_METERED'] });
  assert.equal(c.status, BILLING.UNMETERED);
  assert.equal(c.basis, BASIS.EXPLICIT);
});

test('安卓能力列表缺少 NOT_METERED 判为计费', () => {
  const c = classifyAndroidNetwork({ capabilities: ['NET_CAPABILITY_INTERNET'] });
  assert.equal(c.status, BILLING.METERED);
});

test('安卓没有任何标志时判为 unknown 而不是默认放行', () => {
  const c = classifyAndroidNetwork({});
  assert.equal(c.status, BILLING.UNKNOWN);
  assert.equal(c.basis, BASIS.NONE);
});

// ---------------- iOS：只给网络类型，业务推断 ----------------

test('iOS wifi 推断为不计费（inferred）', () => {
  const c = classifyIosNetwork({ type: 'wifi' });
  assert.equal(c.status, BILLING.UNMETERED);
  assert.equal(c.basis, BASIS.INFERRED);
  assert.equal(c.inferred, true);
});

test('iOS cellular/4g/5g 推断为计费（inferred）', () => {
  assert.equal(classifyIosNetwork({ type: 'cellular' }).status, BILLING.METERED);
  assert.equal(classifyIosNetwork({ type: '5g' }).status, BILLING.METERED);
  assert.equal(classifyIosNetwork({ kind: 'lte' }).basis, BASIS.INFERRED);
});

test('iOS 离线标记 online=false', () => {
  const c = classifyIosNetwork({ type: 'none' });
  assert.equal(c.online, false);
  assert.equal(c.status, BILLING.UNKNOWN);
});

test('iOS 无法识别的网络类型判 unknown', () => {
  assert.equal(classifyIosNetwork({ type: 'unknown-network' }).status, BILLING.UNKNOWN);
  assert.equal(classifyIosNetwork({}).status, BILLING.UNKNOWN);
});

// ---------------- 浏览器：压根没有计费信息 ----------------

test('浏览器即使有 effectiveType/saveData 也一律 unknown', () => {
  const c = classifyWebNetwork({ connection: { effectiveType: '4g', saveData: false } });
  assert.equal(c.status, BILLING.UNKNOWN);
  assert.equal(c.basis, BASIS.NONE);
  // saveData 是省流偏好，不是不计费证据
  const c2 = classifyWebNetwork({ connection: { effectiveType: '3g', saveData: true } });
  assert.equal(c2.status, BILLING.UNKNOWN);
});

test('浏览器离线时 online=false', () => {
  assert.equal(classifyWebNetwork({ online: false }).online, false);
});

// ---------------- 统一收口与门禁 ----------------

test('resolveNetworkBilling 同一个函数盖住三端差异', () => {
  assert.equal(resolveNetworkBilling({ platform: 'android', metered: true }).status, BILLING.METERED);
  assert.equal(resolveNetworkBilling({ platform: 'ios', type: 'cellular' }).status, BILLING.METERED);
  assert.equal(resolveNetworkBilling({ platform: 'web' }).status, BILLING.UNKNOWN);
  assert.equal(resolveNetworkBilling({ platform: 'ios', type: 'wifi' }).status, BILLING.UNMETERED);
});

test('旧版布尔 ctx 经统一函数仍可判定', () => {
  assert.equal(resolveNetworkBilling({ metered: true }).status, BILLING.METERED);
  assert.equal(resolveNetworkBilling({ metered: false }).status, BILLING.UNMETERED);
  assert.equal(resolveNetworkBilling({}).status, BILLING.UNKNOWN);
});

test('门禁：安卓明确不计费放行', () => {
  const g = preloadNetworkGate({ platform: 'android', metered: false });
  assert.equal(g.allow, true);
  assert.equal(g.reason, 'confirmed_unmetered');
});

test('门禁：安卓计费拦截', () => {
  const g = preloadNetworkGate({ platform: 'android', metered: true });
  assert.equal(g.allow, false);
  assert.equal(g.reason, 'metered');
});

test('门禁：iOS wifi 默认放行但标注为推断', () => {
  const g = preloadNetworkGate({ platform: 'ios', type: 'wifi' });
  assert.equal(g.allow, true);
  assert.equal(g.reason, 'inferred_unmetered');
});

test('门禁：iOS cellular 拦截（metered_inferred）', () => {
  const g = preloadNetworkGate({ platform: 'ios', type: 'cellular' });
  assert.equal(g.allow, false);
  assert.equal(g.reason, 'metered_inferred');
});

test('门禁：浏览器无信息 fail-closed 拦截', () => {
  const g = preloadNetworkGate({ platform: 'web' });
  assert.equal(g.allow, false);
  assert.equal(g.reason, 'unknown_billing');
});

test('门禁：严格模式只认明确标志，iOS 推断不放行', () => {
  const g = preloadNetworkGate({ platform: 'ios', type: 'wifi' }, { allowInferredUnmetered: false });
  assert.equal(g.allow, false);
  assert.equal(g.reason, 'inferred_unmetered_not_confirmed');
  assert.equal(preloadNetworkGate({ platform: 'android', metered: false }, { allowInferredUnmetered: false }).allow, true);
});

test('门禁：离线拦截 reason=offline', () => {
  assert.equal(preloadNetworkGate({ platform: 'android', online: false }).reason, 'offline');
  assert.equal(preloadNetworkGate({ platform: 'ios', type: 'none' }).reason, 'offline');
});

test('decidePreload：页面隐藏优先拦截', () => {
  const d = decidePreload({ hidden: true, platform: 'android', metered: false });
  assert.equal(d.allow, false);
  assert.equal(d.reason, 'hidden');
});

test('decidePreload：空上下文（无任何网络信息）按新策略不放行', () => {
  assert.equal(decidePreload({}).allow, false);
  assert.equal(decidePreload({}).reason, 'unknown_billing');
});

test('事故旧安卓门禁永远放行且未强制限制（回归钉死事故形态）', () => {
  const legacy = legacyAndroidPreloadGate();
  assert.equal(legacy.allow, true);
  assert.equal(legacy.enforced, false);
  // 对照：同一计费网络下新门禁必须拦截
  assert.equal(decidePreload({ platform: 'android', metered: true }).allow, false);
});

test('UA 平台识别', () => {
  assert.equal(detectPlatformFromUserAgent('Mozilla (Linux; Android 14; Pixel)'), PLATFORM.ANDROID);
  assert.equal(detectPlatformFromUserAgent('Mozilla (iPhone; CPU iPhone OS 17)'), PLATFORM.IOS);
  assert.equal(detectPlatformFromUserAgent('Mozilla (Windows NT 10.0)'), PLATFORM.WEB);
  assert.equal(detectPlatformFromUserAgent('curl/8'), PLATFORM.UNKNOWN);
});

// ---------------- 首跳概率（埋点计算 + 样本门槛） ----------------

test('firstHopRate = hops / samples', () => {
  const r = firstHopRate({ samples: 5000, hops: 2300 });
  assert.equal(r.probability, 0.46);
});

test('firstHopRate：零样本概率为 null', () => {
  assert.equal(firstHopRate({ samples: 0, hops: 0 }).probability, null);
  assert.equal(firstHopRate({}).probability, null);
});

test('firstHopTable 从会话流汇总首跳并统计无首跳', () => {
  const t = firstHopTable([{ firstHop: 'a' }, { firstHop: 'a' }, { firstHop: 'b' }, { firstHop: null }, {}]);
  assert.equal(t.samples, 5);
  assert.equal(t.noHop, 2);
  const a = t.pages.find((p) => p.id === 'a');
  assert.equal(a.hops, 2);
  assert.equal(a.probability, 0.4);
});

// ---------------- 清单宽度算式 ----------------

test('宽度分 = 概率 × 字节，超过阈值才留（严格大于）', () => {
  const pages = [
    { id: 'eq', bytes: 1000, samples: 1000, hops: 100 }, // p=.1 -> 100 == 阈值
    { id: 'over', bytes: 1000, samples: 1000, hops: 101 }, // p=.101 -> 101 > 阈值
  ];
  const r = selectPreloadManifest(pages, { threshold: 100, minSamples: 10 });
  assert.deepEqual(r.included.map((p) => p.id), ['over']);
  assert.equal(r.excluded[0].reason, 'below_width_threshold');
});

test('样本不足的页面即使宽度分很高也一律剔除', () => {
  const r = selectPreloadManifest([{ id: 'new', bytes: 2_000_000, samples: 12, hops: 2 }], {
    threshold: DEFAULT_WIDTH_THRESHOLD_BYTES,
    minSamples: DEFAULT_MIN_SAMPLES,
  });
  assert.equal(r.included.length, 0);
  assert.equal(r.excluded[0].reason, 'insufficient_samples');
  assert.ok(r.excluded[0].expectedBytes > DEFAULT_WIDTH_THRESHOLD_BYTES); // 噪声高分被样本规则拦下
});

test('样本数等于门槛时视为足够', () => {
  const r = selectPreloadManifest([{ id: 'ok', bytes: 1_000_000, samples: 200, hops: 100 }], { threshold: 100_000 });
  assert.equal(r.included.length, 1); // p=.5 -> 500000 > 100000
});

test('非法概率被剔除', () => {
  const r = selectPreloadManifest([{ id: 'bad', bytes: 100, probability: 1.5, samples: 999 }]);
  assert.equal(r.excluded[0].reason, 'invalid_probability');
});

test('清单按宽度分降序，前两个给 high 优先级与排名', () => {
  const r = selectPreloadManifest(INCIDENT_PAGES);
  assert.deepEqual(r.included.map((p) => p.id), ['msg-center', 'order-list']);
  assert.equal(r.included[0].rank, 1);
  assert.equal(r.included[0].priority, 'high');
  assert.equal(r.included[1].rank, 2);
  assert.equal(r.included[1].priority, 'high');
  assert.equal(r.count, 2);
  assert.equal(r.totalBytes, 1_200_000); // 0.62MB + 0.58MB
});

test('事故数据集：11 个重/长尾页因宽度不足剔除，新活动页因样本不足剔除', () => {
  const r = selectPreloadManifest(INCIDENT_PAGES);
  const reasons = Object.fromEntries(r.excluded.map((e) => [e.id, e.reason]));
  assert.equal(reasons['new-campaign-x'], 'insufficient_samples');
  for (const id of ['video-feed', 'live-room', 'mall-home', 'map-nearby', 'coupon-center', 'news-detail', 'user-profile', 'search-results', 'settings', 'about']) {
    assert.equal(reasons[id], 'below_width_threshold', `${id} 应因宽度不足被剔`);
  }
  assert.equal(r.excluded.length, 11);
});

test('收窄清单覆盖 86% 的首跳会话（4300/5000）', () => {
  const r = selectPreloadManifest(INCIDENT_PAGES);
  const coveredHops = r.included.reduce((s, p) => s + p.hops, 0);
  assert.equal(coveredHops, 4300);
  assert.ok(Math.abs(coveredHops / 5000 - 0.86) < 1e-9);
});

test('选择器不修改输入对象', () => {
  const input = [{ id: 'a', bytes: 1_000_000, samples: 5000, hops: 3000 }];
  const snapshot = { ...input[0] };
  selectPreloadManifest(input);
  assert.deepEqual(input[0], snapshot);
  assert.equal(input[0].rank, undefined);
});

// ---------------- 配置表结构 ----------------

test('buildManifestConfig 产出与线上配置一致的结构', () => {
  const selection = selectPreloadManifest(INCIDENT_PAGES);
  const config = buildManifestConfig({ sourcePage: 'home', home: { id: 'home', path: '/', bytes: HOME_BYTES }, selection, generatedAt: '2026-12-08T00:00:00.000Z' });
  assert.equal(config.schema, 'preload-manifest-config/v1');
  assert.equal(config.version, 1);
  assert.equal(config.sourcePage, 'home');
  assert.equal(config.policy.widthFormula, 'firstHopProbability * pageBytes');
  assert.equal(config.policy.inclusionRule, 'expectedBytes > widthThresholdBytes');
  assert.equal(config.manifest.pageCount, 2);
  assert.equal(config.manifest.totalBytes, 1_200_000);
  assert.deepEqual(config.manifest.pages.map((p) => p.pageId), ['msg-center', 'order-list']);
  assert.equal(config.manifest.pages[0].firstHopProbability, 0.46);
  assert.equal(config.manifest.pages[0].expectedBytes, 285200);
  // decisions 留痕包含全部候选
  assert.equal(config.decisions.length, INCIDENT_PAGES.length);
  assert.ok(config.decisions.some((d) => d.pageId === 'new-campaign-x' && d.rejectReason === 'insufficient_samples'));
});

test('manifestConfigRows 字段与 DDL 列一一对应', () => {
  const config = buildManifestConfig({ selection: selectPreloadManifest(INCIDENT_PAGES), generatedAt: '2026-12-08 00:00:00.000' });
  const rows = manifestConfigRows(config);
  assert.equal(rows.length, 2);
  const ddlCols = [...PRELOAD_MANIFEST_TABLE_DDL.matchAll(/^\s{2}([a-z_]+)\s+(BIGINT|INT|VARCHAR|DECIMAL|ENUM|DATETIME)/gm)].map((m) => m[1]);
  for (const col of ddlCols) {
    assert.ok(col in rows[0] || col === 'id', `DDL 列 ${col} 在配置行中缺失`);
  }
  assert.equal(rows[0].page_id, 'msg-center');
  assert.equal(rows[0].decision, 'included');
  assert.equal(rows[0].width_threshold, DEFAULT_WIDTH_THRESHOLD_BYTES);
});

test('renderManifestConfigSql 包含建表与生效行插入，字符串转义', () => {
  const config = buildManifestConfig({
    selection: selectPreloadManifest([{ id: "o'reilly", path: "/o'reilly", bytes: 700_000, samples: 5000, hops: 2500 }], { threshold: 100_000 }),
    generatedAt: '2026-12-08T00:00:00.000Z',
  });
  const sql = renderManifestConfigSql(config);
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS preload_manifest_config'));
  assert.ok(sql.includes('INSERT INTO preload_manifest_config'));
  assert.ok(sql.includes("o''reilly")); // 单引号已转义
});

// ---------------- 收益差值 ----------------

test('downloadWaitMs 按吞吐换算等待', () => {
  assert.equal(downloadWaitMs(125_000, 125_000), 1000); // 125KB / 125KBps = 1s
  assert.equal(downloadWaitMs(100, 0), null);
});

test('prefetchBenefit 手算：成本确定、等待收益按概率兑现', () => {
  const r = prefetchBenefit({ bytes: 1_000_000, probability: 0.5, waitSavedMs: 1000, timeValueCnyPerHour: 36, priceCnyPerByte: 0.001 });
  assert.equal(r.expectedWaitSavedMs, 500);
  assert.equal(r.waitValueCny, 0.005); // 0.5s * 36元/h
  assert.equal(r.trafficCostCny, 1000); // 1MB * 0.001元/B
  assert.equal(r.netCny, 0.005 - 1000);
  assert.equal(r.verdict, 'negative');
});

test('计费网络下全量清单收益差值必然为负（事故口径）', () => {
  const pricePerByte = 386 / 312_000_000; // 386 元 / 312MB 账单隐含单价
  const econ = manifestBenefit(INCIDENT_PAGES, { throughputBps: 125_000, timeValueCnyPerHour: 30, priceCnyPerByte: pricePerByte });
  assert.equal(econ.totalBytes, OLD_MANIFEST_BYTES);
  assert.ok(econ.totalTrafficCostCny > 380); // 310.2MB 约 383.8 元
  assert.ok(econ.netCny < 0);
  assert.equal(econ.verdict, 'negative');
  const be = breakEvenTimeValueCnyPerHour({ trafficCostCny: econ.totalTrafficCostCny, expectedWaitSavedMs: econ.totalExpectedWaitSavedMs });
  assert.ok(be > 100_000); // 转正需要十万元/小时以上的时间单价，现实不可能
});

test('不计费网络（单价 0）下收窄清单收益为正', () => {
  const sel = selectPreloadManifest(INCIDENT_PAGES);
  const econ = manifestBenefit(sel.included, { throughputBps: 125_000, timeValueCnyPerHour: 30, priceCnyPerByte: 0 });
  assert.equal(econ.totalTrafficCostCny, 0);
  assert.ok(econ.netCny > 0); // 省下的首跳等待是净收益
});

test('即使是收窄清单，按漫游单价计费时差值仍为负——所以计费网络必须硬拦', () => {
  const pricePerByte = 386 / 312_000_000;
  const sel = selectPreloadManifest(INCIDENT_PAGES);
  const econ = manifestBenefit(sel.included, { throughputBps: 125_000, timeValueCnyPerHour: 30, priceCnyPerByte: pricePerByte });
  assert.ok(econ.netCny < 0);
});

// ---------------- 8 秒窗口时间线 ----------------

test('旧全量计划的时间戳全部落在第 3~11 秒窗口内', () => {
  const tl = buildWindowTimeline({ homeBytes: HOME_BYTES, pages: INCIDENT_PAGES });
  assert.equal(tl.startSec, 3);
  assert.equal(tl.endSec, 11);
  assert.ok(tl.records.every((r) => r.atSec >= 3 && r.atSec <= 11));
  assert.equal(tl.totalBytes, HOME_BYTES + OLD_MANIFEST_BYTES); // 312.0MB
  assert.equal(tl.preloadBytes, OLD_MANIFEST_BYTES);
});

test('收窄计划 + 首页恰好 3MB，两个预取分别落在窗口两端', () => {
  const sel = selectPreloadManifest(INCIDENT_PAGES);
  const tl = buildWindowTimeline({ homeBytes: HOME_BYTES, pages: sel.included });
  assert.equal(tl.totalBytes, 3_000_000); // 1.8MB 首页 + 1.2MB 清单
  const preload = tl.records.filter((r) => r.kind === 'preload');
  assert.deepEqual(preload.map((r) => [r.id, r.atSec]), [
    ['msg-center', 3],
    ['order-list', 11],
  ]);
});

// ---------------- 端到端编排：三端同一函数 ----------------

test('端到端：安卓计费上下文 -> 门禁拦截，清单虽收窄也零预取字节', () => {
  const plan = planPreload({ platform: 'android', metered: true }, INCIDENT_PAGES);
  assert.equal(plan.allowed, false);
  assert.equal(plan.reason, 'metered');
  assert.deepEqual(plan.fetches, []);
  assert.equal(plan.preloadBytes, 0);
  assert.equal(plan.selection.count, 2); // 清单仍按算式生成，供配置与观测
});

test('端到端：安卓不计费 -> 只拉收窄的 2 页 1.2MB', async () => {
  const plan = planPreload({ platform: 'android', metered: false }, INCIDENT_PAGES);
  assert.equal(plan.allowed, true);
  assert.equal(plan.reason, 'confirmed_unmetered');
  assert.equal(plan.fetches.length, 2);
  assert.equal(plan.preloadBytes, 1_200_000);
  const executed = await executePreloadPlan(plan);
  assert.equal(executed.fired, true);
  assert.equal(executed.bytes, 1_200_000);
});

test('端到端：iOS wifi 放行、iOS cellular 与 web 拦截', () => {
  assert.equal(planPreload({ platform: 'ios', type: 'wifi' }, INCIDENT_PAGES).allowed, true);
  const iosCell = planPreload({ platform: 'ios', type: 'cellular' }, INCIDENT_PAGES);
  assert.equal(iosCell.allowed, false);
  assert.equal(iosCell.preloadBytes, 0);
  const web = planPreload({ platform: 'web' }, INCIDENT_PAGES);
  assert.equal(web.allowed, false);
  assert.equal(web.reason, 'unknown_billing');
});

test('端到端：被拦截的计划执行器不调用 loader', async () => {
  let calls = 0;
  const plan = planPreload({ platform: 'web' }, INCIDENT_PAGES);
  const out = await executePreloadPlan(plan, async () => {
    calls += 1;
    return { bytes: 1 };
  });
  assert.equal(out.fired, false);
  assert.equal(calls, 0);
});

// ---------------- 事故账单数字闭环 ----------------

test('账单数字闭环：旧窗口 312MB 按隐含单价恰为 386 元；新窗口 3MB', () => {
  const pricePerMb = 386 / 312;
  const oldWindowMb = (HOME_BYTES + OLD_MANIFEST_BYTES) / 1_000_000;
  const newWindowMb = (HOME_BYTES + 1_200_000) / 1_000_000;
  assert.equal(oldWindowMb, 312);
  assert.equal(newWindowMb, 3);
  assert.ok(Math.abs(oldWindowMb * pricePerMb - 386) < 1e-9);
  // 同一账单口径下，重来一次的流量费用从 386 元降到约 3.71 元（计费网络上门禁还会再拦掉预取）
  assert.ok(Math.abs(newWindowMb * pricePerMb - 3.7115) < 0.001);
});
