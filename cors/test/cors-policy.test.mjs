
// 三结论策略层与「同批请求重放两次响应头一致」验收测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  ORIGIN_MATCH_RULE,
  ORIGIN_MATCH_RULE_CODE,
  CORS_CONFIG_CHANGE_INTERVAL_SECONDS,
  PREFLIGHT_CACHE_SAFETY_RATIO,
  PREFLIGHT_MAX_AGE_SECONDS,
  HEADER_GENERATION_LOCATION,
  HEADER_LOCATION_CODE,
  withinTolerance,
  derivePreflightMaxAge,
  chooseHeaderLocation,
  preflightHeaders,
  actualResponseHeaders,
  replayBatch,
  collectCorsHeaderLines,
  singleProducerLayers,
  dualProducerLayers,
  createCorsMiddleware,
  validateConfig,
} from '../src/cors.mjs';

const WHITELIST = ['https://a.com', 'https://api.a.com', '*.a.com', 'https://b.example'];

function rawRequest(port, opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}
function rawCount(resp, name) {
  let n = 0;
  for (let i = 0; i < resp.rawHeaders.length; i += 2) if (resp.rawHeaders[i].toLowerCase() === name) n += 1;
  return n;
}
function corsSnapshot(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.startsWith('access-control-') || k === 'vary') out[k] = v;
  }
  return out;
}

test('结论2常量：maxAge 由变更间隔推导且严格短于间隔，落在两成容差带内', () => {
  assert.equal(PREFLIGHT_MAX_AGE_SECONDS, 300);
  assert.equal(CORS_CONFIG_CHANGE_INTERVAL_SECONDS, 3600);
  assert.equal(PREFLIGHT_MAX_AGE_SECONDS / CORS_CONFIG_CHANGE_INTERVAL_SECONDS, 1 / PREFLIGHT_CACHE_SAFETY_RATIO);
  assert.ok(PREFLIGHT_MAX_AGE_SECONDS < CORS_CONFIG_CHANGE_INTERVAL_SECONDS);
  assert.equal(derivePreflightMaxAge(), 300);
  assert.ok(withinTolerance(PREFLIGHT_MAX_AGE_SECONDS, CORS_CONFIG_CHANGE_INTERVAL_SECONDS / PREFLIGHT_CACHE_SAFETY_RATIO));
  assert.throws(() => derivePreflightMaxAge({ changeIntervalSeconds: 0 }), RangeError);
  assert.throws(() => derivePreflightMaxAge({ safetyRatio: 1 }), RangeError);
});

test('结论3打分：(散落度, 排错难度) 排序选应用唯一生成', () => {
  const d = chooseHeaderLocation();
  assert.equal(d.chosen, 'application');
  assert.equal(d.code, HEADER_LOCATION_CODE);
  assert.equal(HEADER_GENERATION_LOCATION, 'application-only');
  assert.deepEqual(d.ranking.map((r) => r.key), ['application', 'gateway']);
  assert.ok(d.ranking[0].configScatter <= d.ranking[1].configScatter);
  assert.ok(d.ranking[0].debugDifficulty < d.ranking[1].debugDifficulty);
  assert.equal(d.rejectedDual.key, 'dual');
});

test('结论1规则标识与白名单公式', () => {
  assert.equal(ORIGIN_MATCH_RULE, 'whitelist-exact-echo');
  assert.equal(ORIGIN_MATCH_RULE_CODE, 1);
  assert.equal(validateConfig({ allowed: ['*'], credentials: true }).reason, 'wildcard_with_credentials');
  assert.equal(validateConfig({ allowed: WHITELIST, credentials: true }).ok, true);
});

test('预检头：带凭据回显具体来源并带齐缓存/凭据/Vary', () => {
  const h = preflightHeaders('https://a.com', { allowed: WHITELIST, credentials: true, requestHeaders: ['X-Token', 'x-token'] });
  assert.equal(h['access-control-allow-origin'], 'https://a.com');
  assert.equal(h['access-control-allow-credentials'], 'true');
  assert.equal(h['access-control-max-age'], '300');
  assert.equal(h.vary, 'Origin');
  assert.equal(h['access-control-allow-headers'], 'x-token'); // 去重 + 小写归一
  assert.match(h['access-control-allow-methods'], /PUT/);
});

test('预检头：一级子域命中后回显请求来源，多级与伪造后缀不出头', () => {
  assert.equal(preflightHeaders('https://shop.a.com', { allowed: WHITELIST })['access-control-allow-origin'], 'https://shop.a.com');
  assert.deepEqual(preflightHeaders('https://x.y.a.com', { allowed: WHITELIST }), {});
  assert.deepEqual(preflightHeaders('https://a.com.evil.com', { allowed: WHITELIST }), {});
  assert.deepEqual(preflightHeaders('https://evil.com', { allowed: WHITELIST }), {});
});

test('非法配置（* + 凭据）fail-closed，不产出 CORS 头', () => {
  assert.deepEqual(preflightHeaders('https://a.com', { allowed: ['*'], credentials: true }), {});
  assert.deepEqual(actualResponseHeaders('https://a.com', { allowed: ['*'], credentials: true }), {});
  assert.throws(() => createCorsMiddleware({ allowed: ['*'], credentials: true }), /wildcard_with_credentials/);
});

test('实际响应头不带 Max-Age，但凭据标记与 Vary 齐全', () => {
  const h = actualResponseHeaders('https://a.com', { allowed: WHITELIST, credentials: true });
  assert.equal(h['access-control-allow-origin'], 'https://a.com');
  assert.equal(h['access-control-allow-credentials'], 'true');
  assert.equal(h['access-control-max-age'], undefined);
  assert.equal(h.vary, 'Origin');
});

test('硬验收：同一批请求重放两次，响应头快照逐键一致', () => {
  const policy = { allowed: WHITELIST, credentials: false, methods: ['GET', 'PUT', 'OPTIONS'] };
  const batch = [
    { id: 1, method: 'OPTIONS', origin: 'https://a.com', requestHeaders: ['x-token'], credentials: true },
    { id: 2, method: 'GET', origin: 'https://shop.a.com' },
    { id: 3, method: 'OPTIONS', origin: 'https://x.y.a.com' },
    { id: 4, method: 'GET', origin: 'https://evil.com' },
    { id: 5, method: 'GET', origin: null },
  ];
  const a = replayBatch(batch, policy);
  const b = replayBatch(batch, policy);
  const c = replayBatch(batch, policy);
  assert.deepEqual(b, a);
  assert.equal(JSON.stringify(c), JSON.stringify(a));
  // 每个命中用例的 ACAO 都等于请求来源（无通配回显）
  assert.equal(a[0].headers['access-control-allow-origin'], 'https://a.com');
  assert.equal(a[1].headers['access-control-allow-origin'], 'https://shop.a.com');
  assert.deepEqual(a[2].headers, {});
  assert.deepEqual(a[3].headers, {});
  assert.deepEqual(a[4].headers, {});
});

test('头部生成位置：单生产者无重复；双写检出两个 ACAO', () => {
  const app = preflightHeaders('https://a.com', { allowed: WHITELIST, credentials: true });
  const single = collectCorsHeaderLines(singleProducerLayers(app));
  assert.equal(single.hasDuplicateCorsHeaders, false);
  const dual = collectCorsHeaderLines(dualProducerLayers(app, { 'access-control-allow-origin': 'https://a.com' }));
  assert.equal(dual.hasDuplicateCorsHeaders, true);
  const acao = dual.duplicates.find((d) => d.name === 'access-control-allow-origin');
  assert.equal(acao.occurrences, 2);
  assert.deepEqual(acao.layers.sort(), ['app-cors-middleware', 'gateway-cors']);
});

test('真实 HTTP：带凭据预检/实际请求两轮重放头一致且只有一个 ACAO 行', async () => {
  const policy = { allowed: WHITELIST, credentials: true };
  const server = http.createServer(createCorsMiddleware(policy, (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cases = [
      { method: 'OPTIONS', path: '/api/x', headers: { origin: 'https://a.com', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-token' } },
      { method: 'GET', path: '/api/x', headers: { origin: 'https://a.com' } },
      { method: 'OPTIONS', path: '/api/x', headers: { origin: 'https://shop.a.com', 'access-control-request-method': 'DELETE' } },
      { method: 'GET', path: '/api/x', headers: { origin: 'https://evil.com' } },
    ];
    const rounds = [];
    for (let round = 0; round < 2; round += 1) {
      const snaps = [];
      for (const c of cases) {
        const r = await rawRequest(port, c);
        snaps.push({ status: r.status, snap: corsSnapshot(r.headers), acaoLines: rawCount(r, 'access-control-allow-origin') });
      }
      rounds.push(snaps);
    }
    assert.deepEqual(rounds[1].map((r) => r.snap), rounds[0].map((r) => r.snap));
    assert.equal(rounds[0][0].status, 204);
    assert.equal(rounds[0][0].snap['access-control-allow-origin'], 'https://a.com');
    assert.equal(rounds[0][0].snap['access-control-allow-credentials'], 'true');
    assert.equal(rounds[0][0].snap['access-control-max-age'], '300');
    assert.equal(rounds[0][0].acaoLines, 1);
    assert.equal(rounds[0][1].status, 200);
    assert.equal(rounds[0][1].snap['access-control-max-age'], undefined);
    assert.equal(rounds[0][2].snap['access-control-allow-origin'], 'https://shop.a.com');
    assert.equal(rounds[0][2].acaoLines, 1);
    assert.equal(rounds[0][3].snap['access-control-allow-origin'], undefined);
    assert.equal(rounds[0][3].acaoLines, 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
