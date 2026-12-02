#!/usr/bin/env node
// cors/verify.mjs
// 跨域三结论的可复现核验：
//   结论 1 允许来源匹配规则：白名单精确 + 一级子域通配，命中即回显请求 Origin；
//                          带凭据禁用 *；用一批正反例逐条钉死判定。
//   结论 2 预检缓存时长：maxAge 由配置变更间隔推导（3600s / 12 = 300s），
//                          并用确定性变更事件模拟比较 600/300/60 三档的滞后窗口，
//                          三个随机种子下实测偏差均在 ±20% 容差带内。
//   结论 3 头部生成位置：按 (配置散落度, 排错难度) 排序选「应用唯一生成」；
//                          纯层模型复现双写重复头，真实 HTTP 服务断言只有一个 ACAO 行。
// 硬验收：同一批请求在纯函数管线与真实 HTTP 上各重放两次，响应头逐键一致。
// 运行：node cors/verify.mjs   （退出码非 0 表示不变量被破坏）

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import {
  ORIGIN_MATCH_RULE,
  ORIGIN_MATCH_RULE_CODE,
  SUBDOMAIN_WILDCARD_MAX_LEVELS,
  CORS_CONFIG_CHANGE_INTERVAL_SECONDS,
  PREFLIGHT_CACHE_SAFETY_RATIO,
  PREFLIGHT_MAX_AGE_SECONDS,
  PREFLIGHT_MAX_AGE_CAP_SECONDS,
  HEADER_GENERATION_LOCATION,
  HEADER_LOCATION_CODE,
  chooseHeaderLocation,
  withinTolerance,
  derivePreflightMaxAge,
  preflightHeaders,
  replayBatch,
  collectCorsHeaderLines,
  singleProducerLayers,
  dualProducerLayers,
  createCorsMiddleware,
  validateConfig,
  CORS_CONCLUSIONS,
} from './src/cors.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.join(here, 'verification-results.json');
const failures = [];
const check = (cond, label, detail) => {
  if (!cond) failures.push({ label, detail: detail ?? null });
};

// 确定性伪随机：只用于变更事件模拟，绝不参与响应头生成。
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

// ---------------------------------------------------------------------------
// 批次定义：每条带期望判定，覆盖故事里的全部坑位
// ---------------------------------------------------------------------------
const WHITELIST = ['https://a.com', 'https://api.a.com', 'https://b.example', '*.a.com'];
const POLICY = {
  allowed: WHITELIST,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: false,
};

const batch = [
  { id: 'B01-cred-preflight-exact', method: 'OPTIONS', origin: 'https://a.com', requestHeaders: ['x-token', 'content-type'], credentials: true,
    expect: { matched: true, allowOrigin: 'https://a.com', credentials: 'true', maxAge: String(PREFLIGHT_MAX_AGE_SECONDS), allowHeadersIncludes: 'x-token' } },
  { id: 'B02-cred-get-exact', method: 'GET', origin: 'https://a.com', credentials: true,
    expect: { matched: true, allowOrigin: 'https://a.com', credentials: 'true', noMaxAge: true } },
  { id: 'B03-cred-preflight-api-exact', method: 'OPTIONS', origin: 'https://api.a.com', requestHeaders: ['authorization'], credentials: true,
    expect: { matched: true, allowOrigin: 'https://api.a.com', credentials: 'true', maxAge: String(PREFLIGHT_MAX_AGE_SECONDS) } },
  { id: 'B04-wildcard-one-level-preflight', method: 'OPTIONS', origin: 'https://shop.a.com', requestHeaders: ['x-request-id'],
    expect: { matched: true, allowOrigin: 'https://shop.a.com', maxAge: String(PREFLIGHT_MAX_AGE_SECONDS), allowHeadersIncludes: 'x-request-id' } },
  { id: 'B05-wildcard-one-level-get', method: 'GET', origin: 'https://img.a.com',
    expect: { matched: true, allowOrigin: 'https://img.a.com' } },
  { id: 'B06-multi-level-rejected', method: 'OPTIONS', origin: 'https://x.y.a.com',
    expect: { matched: false } },
  { id: 'B07-suffix-spoof-rejected', method: 'GET', origin: 'https://a.com.evil.com',
    expect: { matched: false } },
  { id: 'B08-foreign-rejected', method: 'OPTIONS', origin: 'https://evil.example',
    expect: { matched: false } },
  { id: 'B09-null-origin-rejected', method: 'GET', origin: null,
    expect: { matched: false } },
  { id: 'B10-b-example-noncred', method: 'GET', origin: 'https://b.example',
    expect: { matched: true, allowOrigin: 'https://b.example', noCredentials: true } },
  { id: 'B11-put-preflight-methods', method: 'OPTIONS', origin: 'https://b.example', requestHeaders: [],
    expect: { matched: true, allowMethodsIncludes: 'PUT' } },
  { id: 'B12-custom-headers-normalized', method: 'OPTIONS', origin: 'https://api.a.com', requestHeaders: ['X-Token', 'X-Trace-Id'],
    expect: { matched: true, allowHeaders: 'x-token, x-trace-id' } },
  { id: 'B13-http-scheme-mismatch', method: 'GET', origin: 'http://a.com',
    expect: { matched: false } },
  { id: 'B14-cred-wildcard-config-failclosed', method: 'OPTIONS', origin: 'https://a.com', credentials: true,
    allowed: ['*'], expect: { matched: false, failClosed: true } },
];

// ---------------------------------------------------------------------------
// 1) 纯函数管线：同一批重放两次，响应头必须完全一致
// ---------------------------------------------------------------------------
const run1 = replayBatch(batch, POLICY);
const run2 = replayBatch(batch, POLICY);
const run3 = replayBatch(batch, POLICY);
const replayIdentical = JSON.stringify(run1) === JSON.stringify(run2) && JSON.stringify(run2) === JSON.stringify(run3);
check(replayIdentical, '同一批请求重放两次（含第三次）响应头不一致', {
  run1: JSON.stringify(run1), run2: JSON.stringify(run2),
});

// 逐条核对期望
const perCase = [];
for (const rec of run1) {
  const req = batch.find((b) => b.id === rec.id);
  const e = req.expect;
  const h = rec.headers;
  const got = {
    matched: Object.keys(h).length > 0,
    allowOrigin: h['access-control-allow-origin'] ?? null,
    credentials: h['access-control-allow-credentials'] ?? null,
    maxAge: h['access-control-max-age'] ?? null,
    allowMethods: h['access-control-allow-methods'] ?? null,
    allowHeaders: h['access-control-allow-headers'] ?? null,
    vary: h.vary ?? null,
  };
  let ok = got.matched === e.matched;
  const reasons = [];
  if (e.matched) {
    if (e.allowOrigin !== undefined && got.allowOrigin !== e.allowOrigin) { ok = false; reasons.push(`ACAO ${got.allowOrigin} != ${e.allowOrigin}`); }
    if (e.credentials === 'true' && got.credentials !== 'true') { ok = false; reasons.push('缺 ACAC:true'); }
    if (e.noCredentials && got.credentials !== null) { ok = false; reasons.push(`不应有 ACAC，实际 ${got.credentials}`); }
    if (e.maxAge !== undefined && got.maxAge !== e.maxAge) { ok = false; reasons.push(`MaxAge ${got.maxAge} != ${e.maxAge}`); }
    if (e.noMaxAge && got.maxAge !== null) { ok = false; reasons.push('实际响应不应带 Max-Age'); }
    if (e.allowHeadersIncludes && !String(got.allowHeaders ?? '').includes(e.allowHeadersIncludes)) { ok = false; reasons.push(`Allow-Headers 缺 ${e.allowHeadersIncludes}`); }
    if (e.allowHeaders && got.allowHeaders !== e.allowHeaders) { ok = false; reasons.push(`Allow-Headers ${got.allowHeaders} != ${e.allowHeaders}`); }
    if (e.allowMethodsIncludes && !String(got.allowMethods ?? '').includes(e.allowMethodsIncludes)) { ok = false; reasons.push(`Allow-Methods 缺 ${e.allowMethodsIncludes}`); }
    if (got.vary !== 'Origin') { ok = false; reasons.push('缺 Vary: Origin'); }
  } else if (e.failClosed) {
    // 非法配置（* + 凭据）下 preflightHeaders 必须返回空映射
    if (Object.keys(h).length !== 0) { ok = false; reasons.push('非法配置未 fail-closed'); }
  }
  check(ok, `批次用例 ${rec.id} 判定不符`, { reasons, got });
  perCase.push({ id: rec.id, ok, ...got });
}

// 白名单匹配统计（结论 1 的量化证据）
const matchedCount = perCase.filter((c) => c.matched).length;
const rejectedCount = perCase.length - matchedCount;
const echoExactCount = perCase.filter((c) => c.allowOrigin && c.allowOrigin === batch.find((b) => b.id === c.id).origin).length;
const verdictC1 = {
  rule: ORIGIN_MATCH_RULE,
  ruleCode: ORIGIN_MATCH_RULE_CODE,
  subdomainWildcardMaxLevels: SUBDOMAIN_WILDCARD_MAX_LEVELS,
  formula: 'Access-Control-Allow-Origin === requestOrigin && matchOrigin(requestOrigin, allowlist)',
  batchSize: batch.length,
  matched: matchedCount, rejected: rejectedCount,
  exactEchoCount: echoExactCount,
  falseAllowCount: perCase.filter((c) => !batch.find((b) => b.id === c.id).expect.matched && c.matched).length,
  wildcardWithCredentialsConfigValid: validateConfig({ allowed: ['*'], credentials: true }),
};
check(verdictC1.falseAllowCount === 0, '存在不该放行却放行的来源');
check(validateConfig({ allowed: ['*'], credentials: true }).ok === false, '* + 凭据 配置校验应非法');

// ---------------------------------------------------------------------------
// 2) 结论 2：maxAge 推导 + 滞后窗口模拟（三种子 + 三档 TTL）
// ---------------------------------------------------------------------------
const derivedMaxAge = derivePreflightMaxAge();
check(PREFLIGHT_MAX_AGE_SECONDS === 300, `策略常量应为 300，实际 ${PREFLIGHT_MAX_AGE_SECONDS}`);
check(derivedMaxAge === PREFLIGHT_MAX_AGE_SECONDS, `derivePreflightMaxAge=${derivedMaxAge} 与常量 ${PREFLIGHT_MAX_AGE_SECONDS} 不一致`);
check(withinTolerance(PREFLIGHT_MAX_AGE_SECONDS, CORS_CONFIG_CHANGE_INTERVAL_SECONDS / PREFLIGHT_CACHE_SAFETY_RATIO, 0.2), 'maxAge 偏离公式目标超过两成');
check(PREFLIGHT_MAX_AGE_SECONDS < CORS_CONFIG_CHANGE_INTERVAL_SECONDS, 'maxAge 必须短于配置变更间隔');
check(derivePreflightMaxAge({ changeIntervalSeconds: 600 }) <= 600 / 2, '短间隔下 safetyRatio 约束应生效');

function changeEvents(seed, meanInterval, horizon) {
  const rand = mulberry32(seed);
  const events = [];
  let t = 0;
  while (t < horizon) {
    t += meanInterval * (0.5 + rand()); // 间隔在 [0.5x, 1.5x] 均值间抖动
    if (t < horizon) events.push(Number(t.toFixed(1)));
  }
  return events;
}

// 聚合预检流每 pfPeriod 秒一次；变更 c 前最近预检刻度 p 的旧缓存于 p+maxAge 过期。
function stalenessSimulation({ maxAge, seed, intervalMean = CORS_CONFIG_CHANGE_INTERVAL_SECONDS, horizon = 30 * 24 * 3600, pfPeriod = 10 }) {
  const changes = changeEvents(seed, intervalMean, horizon);
  const lags = [];
  let staleWindowSeconds = 0;
  let staleHits = 0;
  for (const c of changes) {
    const p = Math.floor(c / pfPeriod) * pfPeriod;
    const lag = Math.max(0, p + maxAge - c);
    lags.push(lag);
    staleWindowSeconds += lag;
    staleHits += Math.floor(lag / pfPeriod);
  }
  const maxLag = Math.max(...lags);
  const meanLag = lags.reduce((a, b) => a + b, 0) / lags.length;
  return {
    maxAge, seed, changeEvents: changes.length,
    maxLagSeconds: Number(maxLag.toFixed(1)),
    meanLagSeconds: Number(meanLag.toFixed(1)),
    staleCacheWindowSeconds: Math.round(staleWindowSeconds),
    stalePreflightHits: staleHits,
    relErrVsNominal: Number((Math.abs(maxLag - maxAge) / maxAge).toFixed(4)),
  };
}

const ttlCandidates = [600, PREFLIGHT_MAX_AGE_SECONDS, 60]; // 旧硬编码基线 / 采纳值 / 更激进
const seeds = [42, 7, 20261203];
const sim = {};
for (const ttl of ttlCandidates) {
  sim[ttl] = seeds.map((seed) => stalenessSimulation({ maxAge: ttl, seed }));
  for (const row of sim[ttl]) {
    check(row.relErrVsNominal <= 0.2, `TTL=${ttl} seed=${row.seed} 实测最大滞后偏离名义值超两成`, row);
  }
}
// 跨种子稳定性：maxLag 的极差/均值 <= 20%
const seedSpread = {};
for (const ttl of ttlCandidates) {
  const maxLags = sim[ttl].map((r) => r.maxLagSeconds);
  const mean = maxLags.reduce((a, b) => a + b, 0) / maxLags.length;
  seedSpread[ttl] = { min: Math.min(...maxLags), max: Math.max(...maxLags), spreadPct: Number(((Math.max(...maxLags) - Math.min(...maxLags)) / mean).toFixed(4)) };
  check(seedSpread[ttl].spreadPct <= 0.2, `TTL=${ttl} 跨种子波动超两成`, seedSpread[ttl]);
}
const verdictC2 = {
  maxAgeSeconds: PREFLIGHT_MAX_AGE_SECONDS,
  changeIntervalSeconds: CORS_CONFIG_CHANGE_INTERVAL_SECONDS,
  safetyRatio: PREFLIGHT_CACHE_SAFETY_RATIO,
  capSeconds: PREFLIGHT_MAX_AGE_CAP_SECONDS,
  ratioMaxAgeToInterval: Number((PREFLIGHT_MAX_AGE_SECONDS / CORS_CONFIG_CHANGE_INTERVAL_SECONDS).toFixed(4)),
  rule: 'maxAge = min(cap, floor(changeInterval / safetyRatio))，且严格 < changeInterval',
  simulation: sim,
  seedSpread,
  conclusion: `采纳 ${PREFLIGHT_MAX_AGE_SECONDS}s：最坏陈旧滞后约 ${sim[PREFLIGHT_MAX_AGE_SECONDS][0].maxLagSeconds}s，较旧基线 600s 的约 ${sim[600][0].maxLagSeconds}s 缩短一半`,
};

// ---------------------------------------------------------------------------
// 3) 结论 3：生成位置打分 + 单生产者/双写重复头检测
// ---------------------------------------------------------------------------
const locationDecision = chooseHeaderLocation();
check(locationDecision.chosen === 'application', '打分排序应选 application', locationDecision.ranking);
check(HEADER_GENERATION_LOCATION === 'application-only' && HEADER_LOCATION_CODE === 1, '位置常量应为 application-only/1');

const appCredHeaders = preflightHeaders('https://a.com', { allowed: WHITELIST, credentials: true });
const gatewayEchoHeaders = { 'access-control-allow-origin': 'https://a.com', 'access-control-allow-credentials': 'true' };
const single = collectCorsHeaderLines(singleProducerLayers(appCredHeaders));
const dual = collectCorsHeaderLines(dualProducerLayers(appCredHeaders, gatewayEchoHeaders));
check(single.hasDuplicateCorsHeaders === false, '单生产者架构不应检出重复 CORS 头', single.duplicates);
check(dual.hasDuplicateCorsHeaders === true, '双写架构应检出重复 CORS 头', dual.duplicates);
const acaoDup = dual.duplicates.find((d) => d.name === 'access-control-allow-origin');
check(acaoDup && acaoDup.occurrences === 2 && acaoDup.layers.length === 2, '双写应产生两个 ACAO 值且来自两层', acaoDup);
const verdictC3 = {
  chosen: locationDecision.chosen,
  code: locationDecision.code,
  location: HEADER_GENERATION_LOCATION,
  ranking: locationDecision.ranking.map((r) => ({ key: r.key, code: r.code, configScatter: r.configScatter, debugDifficulty: r.debugDifficulty, seesBusiness: r.seesBusiness })),
  rejectedDual: locationDecision.rejectedDual,
  singleProducerDuplicates: single.duplicates,
  dualProducerDuplicates: dual.duplicates,
  gatewayConfigArtifact: 'cors/gateway/nginx-cors.example.conf',
  rule: 'CORS 头只在一处生成：应用中间件唯一生成，网关透传不写 Access-Control-*',
};

// 机器可读结论常量必须与本次核验值同值（供评审/核验脚本直接 import）
check(CORS_CONCLUSIONS.originMatchRule.code === ORIGIN_MATCH_RULE_CODE, 'CORS_CONCLUSIONS 规则码不一致');
check(CORS_CONCLUSIONS.preflightMaxAge.valueSeconds === PREFLIGHT_MAX_AGE_SECONDS, 'CORS_CONCLUSIONS maxAge 不一致');
check(CORS_CONCLUSIONS.headerGenerationLocation.code === HEADER_LOCATION_CODE, 'CORS_CONCLUSIONS 位置码不一致');
check(CORS_CONCLUSIONS.replayDeterminism.sameBatchReplayTwiceIdenticalHeaders === true, '结论常量应声明重放一致');

// ---------------------------------------------------------------------------
// 4) 真实 HTTP：起一个应用 CORS 中间件服务，同一批请求重放两轮比对响应头
// ---------------------------------------------------------------------------
function rawRequest(port, reqOpts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port: port.host || port, host: '127.0.0.1', ...reqOpts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
// 线上策略就是故事里的「带凭据」接口：白名单（含一级子域规则）+ credentials，
// 出线的 ACAO 永远是回显的具体来源，因此与 ACAC:true 共存合法。
const HTTP_POLICY = { ...POLICY, credentials: true };
const corsServer = http.createServer(createCorsMiddleware(HTTP_POLICY, (req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, path: req.url }));
}));
await new Promise((r) => corsServer.listen(0, '127.0.0.1', r));
const port = corsServer.address().port;

const httpCases = [
  { id: 'H01-cred-preflight', method: 'OPTIONS', path: '/api/orders', headers: { origin: 'https://a.com', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-token' } },
  { id: 'H02-cred-get', method: 'GET', path: '/api/orders', headers: { origin: 'https://a.com', cookie: 'sid=demo' } },
  { id: 'H03-wildcard-preflight', method: 'OPTIONS', path: '/api/orders', headers: { origin: 'https://shop.a.com', 'access-control-request-method': 'DELETE' } },
  { id: 'H04-multilevel-reject', method: 'OPTIONS', path: '/api/orders', headers: { origin: 'https://x.y.a.com', 'access-control-request-method': 'GET' } },
  { id: 'H05-foreign-reject', method: 'GET', path: '/api/orders', headers: { origin: 'https://evil.example' } },
];
function corsHeaderSnapshot(resp) {
  const snap = {};
  for (const [k, v] of Object.entries(resp.headers)) {
    if (k.startsWith('access-control-') || k === 'vary') snap[k] = v;
  }
  return snap;
}
function rawHeaderCount(resp, name) {
  const lower = name.toLowerCase();
  let n = 0;
  for (let i = 0; i < resp.rawHeaders.length; i += 2) if (resp.rawHeaders[i].toLowerCase() === lower) n += 1;
  return n;
}
const httpRound1 = [];
const httpRound2 = [];
for (const c of httpCases) {
  const r1 = await rawRequest(port, { method: c.method, path: c.path, headers: c.headers });
  const r2 = await rawRequest(port, { method: c.method, path: c.path, headers: c.headers });
  httpRound1.push({ id: c.id, status: r1.status, snapshot: corsHeaderSnapshot(r1), acaoRawLines: rawHeaderCount(r1, 'access-control-allow-origin') });
  httpRound2.push({ id: c.id, status: r2.status, snapshot: corsHeaderSnapshot(r2), acaoRawLines: rawHeaderCount(r2, 'access-control-allow-origin') });
  // 逐案断言
  if (c.id === 'H01-cred-preflight') {
    check(r1.status === 204, `H01 预检应 204，实际 ${r1.status}`);
    check(r1.headers['access-control-allow-origin'] === 'https://a.com', 'H01 ACAO 应回显来源');
    check(r1.headers['access-control-allow-credentials'] === 'true', 'H01 应带 ACAC:true');
    check(r1.headers['access-control-max-age'] === String(PREFLIGHT_MAX_AGE_SECONDS), 'H01 Max-Age 应为策略值');
    check(String(r1.headers['access-control-allow-methods']).includes('PUT'), 'H01 Allow-Methods 应含 PUT');
    check(rawHeaderCount(r1, 'access-control-allow-origin') === 1, 'H01 真实响应只能有一个 ACAO 头行');
  }
  if (c.id === 'H02-cred-get') {
    check(r1.status === 200, `H02 实际请求应 200，实际 ${r1.status}`);
    check(r1.headers['access-control-allow-origin'] === 'https://a.com', 'H02 ACAO 应回显来源');
    check(r1.headers['access-control-allow-credentials'] === 'true', 'H02 应带 ACAC:true');
    check(r1.headers['access-control-max-age'] === undefined, 'H02 实际响应不应带 Max-Age');
    check(rawHeaderCount(r1, 'access-control-allow-origin') === 1, 'H02 只能有一个 ACAO 头行');
  }
  if (c.id === 'H03-wildcard-preflight') {
    check(r1.headers['access-control-allow-origin'] === 'https://shop.a.com', 'H03 一级子域应回显具体来源');
    check(rawHeaderCount(r1, 'access-control-allow-origin') === 1, 'H03 只能有一个 ACAO 头行');
  }
  if (c.id === 'H04-multilevel-reject' || c.id === 'H05-foreign-reject') {
    check(r1.headers['access-control-allow-origin'] === undefined, `${c.id} 不应给 CORS 头`);
    check(rawHeaderCount(r1, 'access-control-allow-origin') === 0, `${c.id} 不应有 ACAO 头行`);
  }
}
const httpReplayIdentical = JSON.stringify(httpRound1.map((r) => r.snapshot)) === JSON.stringify(httpRound2.map((r) => r.snapshot));
check(httpReplayIdentical, '真实 HTTP 同一批请求重放两轮响应头不一致', {
  round1: httpRound1.map((r) => r.snapshot), round2: httpRound2.map((r) => r.snapshot),
});
await new Promise((r) => corsServer.close(r));

// 对照：真实 HTTP 双写服务复现重复 ACAO 头行（证明检测口径与浏览器看到的原始头一致）
const dualServer = http.createServer((req, res) => {
  res.setHeader('access-control-allow-origin', ['https://gateway.example', 'https://app.example']);
  res.setHeader('access-control-allow-credentials', 'true');
  res.end();
});
await new Promise((r) => dualServer.listen(0, '127.0.0.1', r));
const dualPort = dualServer.address().port;
const dualResp = await rawRequest(dualPort, { method: 'OPTIONS', path: '/', headers: { origin: 'https://a.com' } });
const dualRawAcaoLines = rawHeaderCount(dualResp, 'access-control-allow-origin');
check(dualRawAcaoLines >= 2, `双写对照服务应出现 ≥2 个 ACAO 原始头行，实际 ${dualRawAcaoLines}`);
await new Promise((r) => dualServer.close(r));

// ---------------------------------------------------------------------------
// 汇总落盘
// ---------------------------------------------------------------------------
const report = {
  generatedAt: new Date().toISOString(),
  scenario: 'mini-serve-lab cors：带凭据回显来源 / 预检缓存时长 / 头部生成位置',
  node: process.version,
  conclusions: {
    c1_originMatch: verdictC1,
    c2_preflightMaxAge: verdictC2,
    c3_headerLocation: verdictC3,
  },
  replayInProcess: { runs: 3, identical: replayIdentical, cases: perCase.length },
  replayOverHttp: { cases: httpCases.length, rounds: 2, headerSnapshotsIdentical: httpReplayIdentical, rounds_detail: { round1: httpRound1, round2: httpRound2 } },
  duplicateHeaderReproduction: { dualRawAcaoLines, pureModelDuplicates: dual.duplicates },
  failures,
  ok: failures.length === 0,
};
writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

const line = '─'.repeat(78);
console.log(line);
console.log('CORS 三结论定量核验（node cors/verify.mjs）');
console.log(line);
console.log(`[1] 来源匹配规则：${ORIGIN_MATCH_RULE}（code=${ORIGIN_MATCH_RULE_CODE}，一级子域通配上限 ${SUBDOMAIN_WILDCARD_MAX_LEVELS}）`);
console.log(`    批次 ${batch.length} 例：放行 ${matchedCount} / 拒绝 ${rejectedCount}，精确回显 ${echoExactCount}，误放 ${verdictC1.falseAllowCount}`);
console.log(`    * + credentials 配置校验：${validateConfig({ allowed: ['*'], credentials: true }).reason}`);
console.log(`[2] 预检缓存时长：${PREFLIGHT_MAX_AGE_SECONDS}s = 间隔 ${CORS_CONFIG_CHANGE_INTERVAL_SECONDS}s / ${PREFLIGHT_CACHE_SAFETY_RATIO}`);
for (const ttl of ttlCandidates) {
  const rows = sim[ttl];
  console.log(`    maxAge=${String(ttl).padStart(3)}s 三种子最大滞后 max=${Math.max(...rows.map((r) => r.maxLagSeconds))}s 跨种子波动 ${seedSpread[ttl].spreadPct * 100}%`);
}
console.log(`[3] 头部生成位置：${locationDecision.chosen}（code=${locationDecision.code}）`);
for (const r of locationDecision.ranking) {
  console.log(`    - ${r.key.padEnd(10)} 散落度=${r.configScatter} 排错难度=${r.debugDifficulty} => ${r.label}`);
}
console.log(`    双写对照：纯模型检出重复字段 ${dual.duplicates.length} 组；真实双写服务原始 ACAO 头行=${dualRawAcaoLines}`);
console.log(line);
console.log(`重放不变量：纯函数 3 轮一致=${replayIdentical}；真实 HTTP 2 轮头快照一致=${httpReplayIdentical}`);
console.log(`结果已写入 ${path.relative(process.cwd(), outFile)}`);
if (failures.length > 0) {
  console.error(`VERIFY FAILED：${failures.length} 项检查未通过`);
  for (const f of failures) console.error(' -', f.label, f.detail ? JSON.stringify(f.detail) : '');
  process.exit(1);
}
console.log('VERIFY OK：三个结论与重放一致性全部通过');
