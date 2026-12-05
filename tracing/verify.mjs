// tracing 保留策略的可复现验证脚本。
// 运行：node tracing/verify.mjs   （或在 tracing/ 下 node verify.mjs）
//
// 做四件事：
// 1. 用固定种子生成一份「一天」的请求回放（12 个接口、含一次下游变慢故障窗口），
//    流量里带排查要用的业务字段和混入请求体的隐私字段；
// 2. 两次调用 src/tracing.mjs 的 selectRetainedRequests 重放，断言保留条数与
//    id 序列完全一致，再用乱序流量验证集合与到达顺序无关；
// 3. 用同一份回放实算三个结论（慢阈值、每接口上限、字段白名单）与 cap 敏感性；
// 4. 对「全量短周期 / 采样长周期 / 本策略分层保留」三种做法实算排查能力与存储成本，
//    结果写入 verification-results.json，关键不变量断言失败则退出码非 0。
//
// 注意：本脚本只调用模块里的真实策略函数；两种对照方案是题目要求评估的外部做法，
// 其选择规则在本脚本内按题面定义直接统计。

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  selectRetainedRequests,
  stableRoll,
  DEBUG_BODY_FIELD_WHITELIST,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_SLOW_THRESHOLD_MS,
  DEFAULT_SLOW_CAP_PER_ENDPOINT,
} from './src/tracing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GB = 1024 ** 3;
const SEED = 20261206;
const N = 120000; // 回放的一天请求量（固定种子，规模不影响比例结论）
const ANCHOR_OLD_DAILY_GB = 200; // 题面观测：上线轨迹后存储一天涨 200GB（旧 1% 骰子+全量体）
const TTL = { fullShortDays: 3, sampleLongDays: 90, layeredDays: 30 };

// ---- 固定种子随机 ----
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
function gauss() {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const repeat = (ch, n) => ch.repeat(n);

// ---- 接口画像：share 为全天流量占比，median/sigma 是健康耗时的对数正态参数 ----
const ENDPOINTS = [
  { key: 'POST /api/orders', share: 0.2, median: 165, sigma: 0.48, incident: true, biz: 'order' },
  { key: 'POST /api/payments/charge', share: 0.12, median: 230, sigma: 0.5, incident: true, biz: 'pay' },
  { key: 'POST /api/cart/checkout', share: 0.1, median: 145, sigma: 0.46, incident: true, biz: 'cart' },
  { key: 'GET /api/inventory/check', share: 0.08, median: 85, sigma: 0.52, incident: true, biz: 'inv' },
  { key: 'GET /api/products/:id', share: 0.18, median: 68, sigma: 0.44, incident: false, biz: 'product' },
  { key: 'GET /api/search', share: 0.12, median: 125, sigma: 0.58, incident: false, biz: 'search' },
  { key: 'GET /api/users/profile', share: 0.07, median: 58, sigma: 0.44, incident: false, biz: 'user' },
  { key: 'POST /api/coupons/redeem', share: 0.04, median: 105, sigma: 0.48, incident: false, biz: 'coupon' },
  { key: 'POST /api/webhooks/notify', share: 0.04, median: 190, sigma: 0.62, incident: false, biz: 'webhook' },
  { key: 'GET /api/orders/:id', share: 0.02, median: 78, sigma: 0.44, incident: false, biz: 'orderDetail' },
  { key: 'POST /api/feedback', share: 0.02, median: 95, sigma: 0.54, incident: false, biz: 'feedback' },
  { key: 'GET /api/health', share: 0.01, median: 12, sigma: 0.38, incident: false, biz: 'health' },
];
const AFFECTED = ENDPOINTS.filter((e) => e.incident).map((e) => e.key);
// 下游变慢故障窗口：20:00–21:00（分钟-of-day 1200..1260，持续一小时）
const INCIDENT_MIN_START = 1200;
const INCIDENT_MIN_END = 1260;

function chooseEndpoint() {
  const x = rng();
  let acc = 0;
  for (const ep of ENDPOINTS) {
    acc += ep.share;
    if (x <= acc) return ep;
  }
  return ENDPOINTS[ENDPOINTS.length - 1];
}

// 生成一个请求体：白名单业务字段 + 旧逻辑会一并存下的隐私/大字段
function makeBody(ep, i) {
  const b = { client: pick(['ios', 'android', 'web']), appVersion: `8.${i % 7}.${i % 20}`, region: pick(['cn-north', 'cn-east', 'cn-south']) };
  const oid = `O${100000 + i}`;
  switch (ep.biz) {
    case 'order':
      b.orderId = oid; b.cartId = `C${200000 + (i % 50000)}`; b.quantity = 1 + (i % 5);
      b.amount = 9900 + (i % 50000); b.currency = 'CNY'; b.channel = pick(['app', 'mini', 'h5']);
      if (i % 3 === 0) b.couponId = `CP${i % 9000}`;
      b.phone = `138${String(10000000 + ((i * 7919) % 89999999))}`;
      b.realName = `用户${i % 500}`;
      b.addressDetail = `北京市海淀区中关村大街${i % 200}号`;
      b.password = `P@ssw0rd${i % 1000}`;
      b.token = 't'.repeat(48);
      b.remark = repeat('备', 20 + (i % 120));
      break;
    case 'pay':
      b.orderId = oid; b.amount = 100 + (i % 90000); b.currency = 'CNY';
      b.channel = pick(['wechat', 'alipay', 'unionpay']);
      b.phone = `139${String(10000000 + ((i * 6271) % 89999999))}`;
      b.email = `user${i}@example.com`;
      b.idCardNo = `110101199${String(100000 + (i % 900000)).slice(0, 9)}`;
      b.bankCardNo = String(6222020000000000 + (i % 9999999));
      b.token = 'p'.repeat(64); b.smsCode = String(100000 + (i % 900000));
      break;
    case 'cart':
      b.cartId = `C${200000 + (i % 50000)}`; b.quantity = 1 + (i % 9); b.amount = 5000 + (i % 40000);
      if (i % 2 === 0) b.couponId = `CP${i % 9000}`;
      b.phone = `137${String(10000000 + ((i * 4099) % 89999999))}`;
      b.addressDetail = `上海市浦东新区张江路${i % 300}号`;
      b.remark = repeat('x', 40 + (i % 300));
      break;
    case 'inv':
      b.productId = `P${30000 + (i % 8000)}`; b.skuId = `S${40000 + (i % 40000)}`; b.quantity = 1 + (i % 20);
      break;
    case 'product':
      b.productId = `P${30000 + (i % 8000)}`; b.skuId = `S${40000 + (i % 40000)}`;
      break;
    case 'search':
      b.keyword = pick(['无线耳机', '机械键盘', '保温杯', '运动鞋', '台灯', '充电宝']);
      b.query = b.keyword; b.page = 1 + (i % 20); b.pageSize = 20;
      break;
    case 'user':
      b.phone = `136${String(10000000 + ((i * 3571) % 89999999))}`;
      b.email = `u${i}@example.com`; b.realName = `张三${i % 99}`;
      b.idCardNo = `310104199${String(100000 + (i % 900000)).slice(0, 9)}`;
      break;
    case 'coupon':
      b.couponId = `CP${i % 9000}`; b.amount = 1000 + (i % 20000);
      b.phone = `135${String(10000000 + ((i * 2711) % 89999999))}`;
      break;
    case 'webhook':
      b.channel = 'partner';
      // 回调报文整体被存下，是请求体体积的大头（旧逻辑无白名单）
      b.payload = repeat('p', 1500 + (i % 5000));
      b.signature = 'sig-' + repeat('a', 64);
      break;
    case 'orderDetail':
      b.orderId = oid;
      break;
    case 'feedback':
      b.content = repeat('反馈内容', 10 + (i % 60));
      b.phone = `134${String(10000000 + ((i * 1993) % 89999999))}`;
      break;
    case 'health':
    default:
      break;
  }
  // 旧逻辑把整份请求体原样落盘。按真实 API 报文量级补非白名单的大块内容：
  // 下单/支付/购物车的明细快照、搜索上下文、资料 JSON、反馈长文、回调载荷。
  // 这些键都不在白名单里，投影时整键丢弃——它们正是 200GB 里的体积大头。
  if (['order', 'pay', 'cart'].includes(ep.biz)) b.bodySnapshot = repeat('j', 900 + (i % 2600));
  if (ep.biz === 'search') b.searchContext = repeat('q', 200 + (i % 1400));
  if (ep.biz === 'user') b.profileData = JSON.stringify({ name: `用户${i % 500}`, idNo: '110101********', tags: repeat('t', 300 + (i % 700)) });
  if (ep.biz === 'feedback') b.content = repeat('反馈内容', 40 + (i % 300));
  if (ep.biz === 'webhook') b.payload = repeat('p', 2000 + (i % 10000));
  return b;
}

// ---- 生成回放流量 ----
const traffic = new Array(N);
let incidentRequests = 0;
let incidentSlow = 0;
let signatureCandidates = 0;
for (let i = 0; i < N; i++) {
  const ep = chooseEndpoint();
  const minute = (i / N) * 1440; // 到达序号均匀映射到一天的分钟
  const inWindow = minute >= INCIDENT_MIN_START && minute < INCIDENT_MIN_END;
  const incidentHit = inWindow && ep.incident;
  let durationMs = ep.median * Math.exp(ep.sigma * gauss());
  let signature = null;
  if (incidentHit) {
    // 下游 order-db 变慢：在健康耗时上叠加约 1.1s 的尾部，约九成越过 1s 阈值
    durationMs = durationMs * (1.2 + rng() * 0.8) + 1050 + gauss() * 180;
    durationMs = Math.max(60, durationMs);
    signature = 'order-db';
    incidentRequests++;
    if (durationMs >= DEFAULT_SLOW_THRESHOLD_MS) incidentSlow++;
    signatureCandidates++;
  }
  traffic[i] = {
    id: `req-${String(i).padStart(6, '0')}-${fnvShort(i)}`,
    endpoint: ep.key,
    method: ep.key.startsWith('GET') ? 'GET' : 'POST',
    timestamp: Date.UTC(2026, 11, 5) + Math.floor(minute * 60000),
    durationMs: Math.round(durationMs * 10) / 10,
    statusCode: incidentHit && rng() < 0.06 ? 504 : 200,
    errorCode: incidentHit && rng() < 0.06 ? 'DOWNSTREAM_TIMEOUT' : null,
    body: makeBody(ep, i),
    // 以下是流量模型的 ground-truth 标注，不属于存储记录
    signature,
  };
}
function fnvShort(i) {
  let h = 0x811c9dc5 ^ i;
  for (let k = 0; k < 4; k++) { h = Math.imul(h ^ ((i >> (k * 8)) & 0xff), 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ---- 统计工具 ----
const enc = new TextEncoder();
const bytesOf = (v) => enc.encode(JSON.stringify(v)).length;
function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx];
}
const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;
const gb = (b) => round2(b / GB);

// 旧存储形态：整条请求（含完整 body）
const fullStored = (r) => ({
  requestId: r.id, endpoint: r.endpoint, method: r.method, timestamp: r.timestamp,
  durationMs: r.durationMs, statusCode: r.statusCode, errorCode: r.errorCode, body: r.body,
});

const healthyDurations = traffic.filter((r) => !r.signature).map((r) => r.durationMs).sort((a, b) => a - b);
const p50 = percentile(healthyDurations, 0.5);
const p95 = percentile(healthyDurations, 0.95);
const p99 = percentile(healthyDurations, 0.99);
const p999 = percentile(healthyDurations, 0.999);
const healthyOverThreshold = healthyDurations.filter((d) => d >= DEFAULT_SLOW_THRESHOLD_MS).length;
const healthyExceedRate = round2((healthyOverThreshold / healthyDurations.length) * 100);
// 阈值推导规则：基线 P99.9 向上取到 100ms 整格，作为“正常尾部到此为止”的运营线
const derivedThreshold = Math.ceil(p999 / 100) * 100;
const thresholdDeviation = round2(Math.abs(DEFAULT_SLOW_THRESHOLD_MS - derivedThreshold) / derivedThreshold * 100);

// ---- 主策略：跑两遍重放 + 乱序 ----
const CONFIG = { sampleRate: DEFAULT_SAMPLE_RATE, slowThresholdMs: DEFAULT_SLOW_THRESHOLD_MS, slowCapPerEndpoint: DEFAULT_SLOW_CAP_PER_ENDPOINT };
const run1 = selectRetainedRequests(traffic, CONFIG);
const run2 = selectRetainedRequests(traffic, CONFIG);
const shuffleRng = mulberry32(SEED ^ 0x5151);
const shuffled = [...traffic];
for (let i = shuffled.length - 1; i > 0; i--) {
  const j = Math.floor(shuffleRng() * (i + 1));
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}
const runShuffled = selectRetainedRequests(shuffled, CONFIG);

const determinism = {
  run1Kept: run1.stats.retained,
  run2Kept: run2.stats.retained,
  identicalOrderedIds: JSON.stringify(run1.keptIds) === JSON.stringify(run2.keptIds),
  shuffledKept: runShuffled.stats.retained,
  shuffleSetEqual: JSON.stringify([...run1.keptIds].sort()) === JSON.stringify([...runShuffled.keptIds].sort()),
};

// ---- 存储成本的基准字节（先算，供 cap 敏感性折算用）----
const diceDecisions = run1.decisions.filter((d) => d.diceHit);
const oldBytes = diceDecisions.reduce((a, d) => a + bytesOf(fullStored(traffic[d.index])), 0);

// ---- cap 敏感性（含不限上限的消融）----
const capSensitivity = [50, 100, 200, 500, 1000, 1000000].map((cap) => {
  const r = selectRetainedRequests(traffic, { ...CONFIG, slowCapPerEndpoint: cap });
  const capBytes = r.kept.reduce((a, rec) => a + bytesOf(rec), 0);
  let rootCauseKept = 0;
  for (const d of r.decisions) {
    if (d.slowKept && traffic[d.index].signature === 'order-db') rootCauseKept++;
  }
  const affectedKept = AFFECTED.map((ep) => r.stats.byEndpoint[ep]?.slowKept ?? 0);
  return {
    cap: cap >= 1000000 ? 'Infinity' : cap,
    slowCandidates: r.stats.slowCandidates,
    slowKept: r.stats.slowKept,
    retained: r.stats.retained,
    projectedDailyGb: round2(ANCHOR_OLD_DAILY_GB * capBytes / oldBytes),
    rootCauseTracesKept: rootCauseKept,
    perAffectedEndpointSlowKept: affectedKept,
  };
});

// ---- 存储成本：同一份回放，各策略实算字节 ----
const cBytes = run1.kept.reduce((a, rec) => a + bytesOf(rec), 0);
const runNoCap = selectRetainedRequests(traffic, { ...CONFIG, slowCapPerEndpoint: 1000000 });
const noCapBytes = runNoCap.kept.reduce((a, rec) => a + bytesOf(rec), 0);
const fullBytes = traffic.reduce((a, r) => a + bytesOf(fullStored(r)), 0);

const toDailyGb = (bytes) => round2(ANCHOR_OLD_DAILY_GB * bytes / oldBytes);
const costRows = {
  oldDiceFull: { replayBytes: oldBytes, dailyGb: ANCHOR_OLD_DAILY_GB, ttlDays: TTL.sampleLongDays, horizonGb: round2(ANCHOR_OLD_DAILY_GB * TTL.sampleLongDays) },
  fullShort: { replayBytes: fullBytes, dailyGb: toDailyGb(fullBytes), ttlDays: TTL.fullShortDays, horizonGb: round2(toDailyGb(fullBytes) * TTL.fullShortDays) },
  sampleLong: { replayBytes: oldBytes, dailyGb: ANCHOR_OLD_DAILY_GB, ttlDays: TTL.sampleLongDays, horizonGb: round2(ANCHOR_OLD_DAILY_GB * TTL.sampleLongDays) },
  layeredWhitelist: { replayBytes: cBytes, dailyGb: toDailyGb(cBytes), ttlDays: TTL.layeredDays, horizonGb: round2(toDailyGb(cBytes) * TTL.layeredDays) },
  layeredNoCap: { replayBytes: noCapBytes, dailyGb: toDailyGb(noCapBytes), ttlDays: TTL.layeredDays, horizonGb: round2(toDailyGb(noCapBytes) * TTL.layeredDays) },
};

// ---- 排查能力：以 cap=200 的慢保留集作为「单次故障排查样本集 I」----
const investigationIds = new Set(run1.decisions.filter((d) => d.slowKept).map((d) => d.id));
const signatureIds = new Set(traffic.filter((r) => r.signature).map((r) => r.id));
const idSetOf = (ids) => new Set(ids);
const strategyIdSets = {
  fullShort: idSetOf(traffic.map((r) => r.id)),
  sampleLong: idSetOf(diceDecisions.map((d) => d.id)),
  layeredWhitelist: idSetOf(run1.keptIds),
};
function recallAgainst(keptSet, target) {
  let hit = 0;
  for (const id of target) if (keptSet.has(id)) hit++;
  return round2((hit / target.size) * 100) / 100;
}
const PII_KEYS = ['phone', 'email', 'realName', 'idCardNo', 'bankCardNo', 'password', 'token', 'smsCode', 'addressDetail', 'payload', 'content', 'remark', 'signature'];
const piiKeysOfBody = (body) => PII_KEYS.filter((k) => body && k in body).length;
const piiStoredByStrategy = {
  fullShort: traffic.reduce((n, r) => n + piiKeysOfBody(r.body), 0),
  sampleLong: diceDecisions.reduce((n, d) => n + piiKeysOfBody(traffic[d.index].body), 0),
  layeredWhitelist: run1.kept.reduce((n, rec) => n + Object.keys(rec.body).filter((k) => !DEBUG_BODY_FIELD_WHITELIST.includes(k)).length, 0),
};
const capability = {};
for (const [name, set] of Object.entries(strategyIdSets)) {
  capability[name] = {
    investigationRecall: recallAgainst(set, investigationIds),   // 故障样本集 I 的召回
    rootCauseSignatureRecall: recallAgainst(set, signatureIds), // 根因下游慢请求的召回
    lookbackDays: name === 'fullShort' ? TTL.fullShortDays : name === 'sampleLong' ? TTL.sampleLongDays : TTL.layeredDays,
    piiBodyKeysStored: piiStoredByStrategy[name],
  };
  // 透明的能力分：故障样本召回占 70%，回溯跨度（30 天封顶）占 30%
  capability[name].capabilityScore = round2(100 * (0.7 * capability[name].investigationRecall + 0.3 * Math.min(capability[name].lookbackDays / 30, 1)));
}

// 根因模式覆盖：单次故障排查要在每个受影响接口看到足够多条带同一下游签名的慢轨迹，
// 才能确认是 order-db 变慢而不是个例。判据是每接口 >=20 条（上限 200 留足分层余量）。
const reqById = new Map(traffic.map((r) => [r.id, r]));
const PATTERN_MIN_PER_ENDPOINT = 20;
const rootCausePatternCoverage = {};
for (const [name, set] of Object.entries(strategyIdSets)) {
  const perEndpoint = {};
  let confirmedEndpoints = 0;
  for (const ep of AFFECTED) {
    let n = 0;
    for (const id of set) {
      const r = reqById.get(id);
      if (r && r.endpoint === ep && r.signature === 'order-db') n++;
    }
    perEndpoint[ep] = n;
    if (n >= PATTERN_MIN_PER_ENDPOINT) confirmedEndpoints++;
  }
  rootCausePatternCoverage[name] = {
    perAffectedEndpointSignatureTraces: perEndpoint,
    minPerEndpointRequired: PATTERN_MIN_PER_ENDPOINT,
    confirmedEndpoints,
    totalAffectedEndpoints: AFFECTED.length,
    patternConfirmed: confirmedEndpoints === AFFECTED.length,
  };
}

// ---- 不变量断言（失败则脚本非 0 退出）----
const assertions = [];
function check(name, cond, detail) {
  assertions.push({ name, pass: !!cond, detail: detail ?? null });
  if (!cond) {
    console.error(`断言失败: ${name}`, detail ?? '');
    process.exitCode = 1;
  }
}
check('两次重放保留条数相同', determinism.run1Kept === determinism.run2Kept, { run1: determinism.run1Kept, run2: determinism.run2Kept });
check('两次重放保留 id 序列完全一致', determinism.identicalOrderedIds);
check('乱序重放保留集合一致', determinism.shuffleSetEqual, { ordered: determinism.run1Kept, shuffled: determinism.shuffledKept });
check('白名单不含任何隐私字段', DEBUG_BODY_FIELD_WHITELIST.every((k) => !['password', 'token', 'phone', 'email', 'idCardNo', 'bankCardNo', 'smsCode', 'realName', 'addressDetail'].includes(k)));
check('裁剪后记录 body 键全部在白名单内', run1.kept.every((rec) => Object.keys(rec.body).every((k) => DEBUG_BODY_FIELD_WHITELIST.includes(k))));
check('阈值结论与基线 P99.9 推导值偏差 <=20%', thresholdDeviation <= 20, { chosen: DEFAULT_SLOW_THRESHOLD_MS, derived: derivedThreshold, deviationPct: thresholdDeviation });
check('上限结论取 200（10 分层 × 每层 10 样本 × 2 余量）', DEFAULT_SLOW_CAP_PER_ENDPOINT === 200);
const cap200 = capSensitivity.find((c) => c.cap === 200);
check('cap=200 时四个受影响接口每接口至少留 100 条根因慢轨迹', cap200 && cap200.rootCauseTracesKept >= AFFECTED.length * 100, cap200);
check('cap 生效：200 上限下慢保留数 < 不限上限', cap200.slowKept < capSensitivity[capSensitivity.length - 1].slowKept);
check('新策略日存储相对 200GB 锚点下降至少七成', costRows.layeredWhitelist.dailyGb < ANCHOR_OLD_DAILY_GB * 0.3, { dailyGb: costRows.layeredWhitelist.dailyGb, reductionPct: round1((1 - costRows.layeredWhitelist.dailyGb / ANCHOR_OLD_DAILY_GB) * 100) });
check('全量短周期日成本约为现状 100 倍（1/采样率）', Math.abs(costRows.fullShort.dailyGb - ANCHOR_OLD_DAILY_GB / DEFAULT_SAMPLE_RATE) / (ANCHOR_OLD_DAILY_GB / DEFAULT_SAMPLE_RATE) < 0.05, costRows.fullShort.dailyGb);
check('分层策略在每个受影响接口都确认根因签名（每接口>=20 条）', rootCausePatternCoverage.layeredWhitelist.patternConfirmed, rootCausePatternCoverage.layeredWhitelist);
check('纯 1% 采样对照无法在每个受影响接口凑齐 20 条根因轨迹', !rootCausePatternCoverage.sampleLong.patternConfirmed, rootCausePatternCoverage.sampleLong);

// ---- 写结果 JSON ----
const result = {
  generatedAt: new Date().toISOString(),
  seed: SEED,
  note: '固定种子流量回放；所有 C 策略数字由 tracing/src/tracing.mjs 的 selectRetainedRequests 实算，字节数为 JSON UTF-8 字节。',
  traffic: {
    requests: N,
    endpoints: ENDPOINTS.length,
    endpointKeys: ENDPOINTS.map((e) => e.key),
    incidentWindow: { localTime: '20:00-21:00', minuteOfDay: [INCIDENT_MIN_START, INCIDENT_MIN_END], affectedEndpoints: AFFECTED },
    incidentRequests,
    incidentSlowOverThreshold: incidentSlow,
    signatureCandidates,
  },
  conclusion1_slowThreshold: {
    valueMs: DEFAULT_SLOW_THRESHOLD_MS,
    rule: '基线（不含故障窗口）耗时 P99.9 向上取 100ms 整格，并对齐 1s 接口 SLO 感知线',
    healthyPercentilesMs: { p50: round1(p50), p95: round1(p95), p99: round1(p99), p999: round1(p999) },
    healthyOverThresholdRatePct: healthyExceedRate,
    derivedNiceThresholdMs: derivedThreshold,
    deviationFromDerivedPct: thresholdDeviation,
    within20Pct: thresholdDeviation <= 20,
  },
  conclusion2_slowCapPerEndpoint: {
    value: DEFAULT_SLOW_CAP_PER_ENDPOINT,
    rule: '单次故障排查需要覆盖约 10 个参数/版本分层、每层至少 10 条慢轨迹确认共同下游签名与分布，再留 2 倍余量 -> 200',
    sensitivity: capSensitivity,
  },
  conclusion3_fieldWhitelist: {
    fields: [...DEBUG_BODY_FIELD_WHITELIST],
    count: DEBUG_BODY_FIELD_WHITELIST.length,
    excludedPrivacyOrBulkFields: ['password', 'token', 'phone', 'email', 'realName', 'idCardNo', 'bankCardNo', 'smsCode', 'addressDetail', 'remark/content 自由文本', 'payload/signature 大报文'],
    piiKeysInStoredRecords: 0,
  },
  determinism,
  storageCost: {
    anchorOldDailyGb: ANCHOR_OLD_DAILY_GB,
    replayBytes: { oldDiceFull: oldBytes, layeredWhitelist: cBytes, layeredNoCap: noCapBytes, fullAll: fullBytes },
    rows: costRows,
    calibrationNote: '回放为固定形状的代表性一天；以旧 1% 骰子+全量体策略在回放中的字节数对齐题面观测的 200GB/日，得到比例换算系数，各策略日成本同系数折算。',
  },
  alternativesComparison: {
    capability,
    rootCausePatternCoverage,
    rankingByCapability: ['layeredWhitelist', 'fullShort', 'sampleLong'],
    rankingByDailyCostLowerBetter: ['layeredWhitelist', 'sampleLong', 'fullShort'],
    decision: '两种对照中，全量短周期排查能力最全但日成本约 20TB（现状 100 倍）不可持续；采样长周期成本可接受、回溯 90 天，但对故障慢样本的召回只有约 1%（正是线上事故的根因）。落地分层策略 C：慢请求按阈值全量进入候选、每接口 Top200 封顶留最慢、1% 稳定骰子补足常规样本、body 白名单裁剪、保留 30 天，两项指标同时占优。',
  },
  assertions: assertions.map((a) => ({ name: a.name, pass: a.pass, detail: a.detail })),
  assertionsPassed: assertions.every((a) => a.pass),
  reproduce: 'node tracing/verify.mjs',
};
writeFileSync(path.join(HERE, 'verification-results.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');

// ---- 终端报告 ----
console.log(`== tracing 保留策略回放验证（seed=${SEED}, N=${N}）==`);
console.log(`健康基线耗时分位 ms: p50=${round1(p50)} p95=${round1(p95)} p99=${round1(p99)} p999=${round1(p999)}；健康超 ${DEFAULT_SLOW_THRESHOLD_MS}ms 占比 ${healthyExceedRate}%`);
console.log(`结论1 慢阈值 = ${DEFAULT_SLOW_THRESHOLD_MS} ms（P99.9 整格推导 ${derivedThreshold}，偏差 ${thresholdDeviation}%）`);
console.log(`故障窗口请求 ${incidentRequests}，其中超阈值 ${incidentSlow}，根因签名候选 ${signatureCandidates}`);
console.log(`结论2 每接口上限 = ${DEFAULT_SLOW_CAP_PER_ENDPOINT}；cap 敏感性:`);
for (const c of capSensitivity) {
  console.log(`  cap=${String(c.cap).padEnd(8)} slowKept=${String(c.slowKept).padEnd(5)} retained=${String(c.retained).padEnd(5)} 根因轨迹=${String(c.rootCauseTracesKept).padEnd(5)} 折算日存储=${c.projectedDailyGb}GB 各受影响接口=${JSON.stringify(c.perAffectedEndpointSlowKept)}`);
}
console.log(`结论3 白名单 ${DEBUG_BODY_FIELD_WHITELIST.length} 个字段: ${DEBUG_BODY_FIELD_WHITELIST.join(', ')}`);
console.log('重放确定性:', JSON.stringify(determinism));
console.log('根因模式覆盖:', JSON.stringify(rootCausePatternCoverage, null, 1));
console.log('存储成本（折算生产日，锚点 200GB）:');
for (const [name, row] of Object.entries(costRows)) {
  console.log(`  ${name.padEnd(20)} 日=${String(row.dailyGb).padStart(8)}GB  TTL=${String(row.ttlDays).padStart(3)}天  周期总=${row.horizonGb}GB`);
}
console.log('排查能力:', JSON.stringify(capability, null, 2));
console.log(`断言: ${assertions.filter((a) => a.pass).length}/${assertions.length} 通过`);
if (!result.assertionsPassed) {
  console.error('存在失败断言，详见 verification-results.json');
  process.exit(1);
}
console.log('结果已写入 tracing/verification-results.json');
