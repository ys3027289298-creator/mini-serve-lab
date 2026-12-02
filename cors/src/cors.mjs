
// 跨域：来源匹配、预检、凭据、通配符限制
export function matchOrigin(origin, allowed) {
  if (!origin) return false;
  for (const a of allowed) {
    if (a === '*') return true;
    if (a === origin) return true;
    // 子域通配：*.a.com 只匹配一级
    if (a.startsWith('*.')) {
      const suffix = a.slice(1);
      if (origin.endsWith(suffix)) {
        const prefix = origin.slice(0, origin.length - suffix.length);
        if (prefix && !prefix.includes('.')) return true;
      }
    }
  }
  return false;
}

// 但带凭据时不能用 *，浏览器会拒绝，所以要回显具体来源
export function headers(origin, { allowed = [], methods = ['GET'], credentials = false, maxAge = 600 } = {}) {
  if (!matchOrigin(origin, allowed)) return {};
  const allowOrigin = credentials ? origin : (allowed.includes('*') ? '*' : origin);
  const h = {
    'access-control-allow-origin': allowOrigin,
    'access-control-allow-methods': methods.join(', '),
  };
  if (credentials) h['access-control-allow-credentials'] = 'true';
  if (!credentials) h['access-control-max-age'] = String(maxAge);
  return h;
}

// 预检：非简单请求才需要，简单请求直接放
export function needsPreflight(method, requestHeaders) {
  const simple = ['GET', 'HEAD', 'POST'];
  const simpleHeaders = ['accept', 'accept-language', 'content-language', 'content-type'];
  if (!simple.includes(String(method).toUpperCase())) return true;
  return (requestHeaders ?? []).some((h) => !simpleHeaders.includes(String(h).toLowerCase()));
}

// 凭据与通配符不能共存，配错会被浏览器静默拒绝
export function validateConfig({ allowed, credentials }) {
  if (credentials && allowed.includes('*')) return { ok: false, reason: 'wildcard_with_credentials' };
  return { ok: true };
}

// ============================================================================
// 三结论策略层（与 cors/verify.mjs、artifacts/conclusions.json 对齐）
//
// 结论 1 · 允许来源的匹配规则
//   式子：Access-Control-Allow-Origin === 请求 Origin，且该 Origin 命中白名单。
//   白名单条目支持精确来源与一级子域通配 `*.a.com`（matchOrigin 已实现，
//   只匹配一级）；带凭据时绝不允许 `*`，必须回显具体来源。
//   ORIGIN_MATCH_RULE_CODE：1=白名单精确回显（采用）；0=全通配；2=前缀/包含。
//
// 结论 2 · 预检缓存时长（Access-Control-Max-Age，单位秒）
//   预检缓存 TTL 必须短于 CORS 配置（允许来源/方法）的变更间隔，
//   否则改了允许方法后，老客户端仍在用缓存的旧预检结果。
//   实验室按发布节奏保守取「配置两次变更的最小间隔」3600s（1 小时），
//   TTL 取间隔的 1/12 = 300s（5 分钟）：命中缓存足够省预检，
//   又把配置变更后的滞后上界压到 5 分钟，远小于变更间隔。
//
// 结论 3 · 跨域头部的生成位置
//   CORS 头只能在一处生成：本方案选「应用内 CORS 中间件唯一生成」，
//   网关只透传响应、不再 add_header 任何 Access-Control-* 头，
//   从根上消除网关与应用叠加出两个 ACAO 值的重复头事故。
//   HEADER_LOCATION_CODE：1=应用（采用）；2=网关；3=双写（事故态）。
// ============================================================================

export const ORIGIN_MATCH_RULE = 'whitelist-exact-echo';
export const ORIGIN_MATCH_RULE_CODE = 1;
export const SUBDOMAIN_WILDCARD_MAX_LEVELS = 1;

export const CORS_CONFIG_CHANGE_INTERVAL_SECONDS = 3600;
export const PREFLIGHT_CACHE_SAFETY_RATIO = 12;
export const PREFLIGHT_MAX_AGE_SECONDS = CORS_CONFIG_CHANGE_INTERVAL_SECONDS / PREFLIGHT_CACHE_SAFETY_RATIO; // 300
export const PREFLIGHT_MAX_AGE_CAP_SECONDS = 600; // 旧硬编码默认 600 即“太长”的基线，保留为上限

export const HEADER_GENERATION_LOCATION = 'application-only';
export const HEADER_LOCATION_CODE = 1;

// 两个候选位置各算一次「配置散落度」（CORS 策略/头部出现在几个配置点，越小越好）
// 与「排错难度」（0..5，跨层/跨进程、应用自检不可见、重复头浏览器行为不一致）。
export const HEADER_LOCATION_OPTIONS = Object.freeze({
  application: {
    code: 1,
    label: '应用内 CORS 中间件统一生成',
    configScatter: 1,
    debugDifficulty: 2,
    seesBusiness: true,
    crossBoundary: false,
    duplicateRisk: 'single-owner，无重复头',
  },
  gateway: {
    code: 2,
    label: '网关统一生成（应用不再出 CORS 头）',
    configScatter: 1,
    debugDifficulty: 4,
    seesBusiness: false,
    crossBoundary: true,
    duplicateRisk: '应用仍可能叠加，跨边界排错难',
  },
  dual: {
    code: 3,
    label: '网关 + 应用双写（本次事故态）',
    configScatter: 2,
    debugDifficulty: 5,
    seesBusiness: true,
    crossBoundary: true,
    duplicateRisk: '两个 ACAO 值，浏览器处理不一致',
  },
});

// 按 (配置散落度 asc, 排错难度 asc) 排序选一个；双写态是事故根因，直接排除。
export function chooseHeaderLocation() {
  const candidates = ['application', 'gateway'].map((key) => ({ key, ...HEADER_LOCATION_OPTIONS[key] }));
  const ranking = [...candidates].sort(
    (a, b) => a.configScatter - b.configScatter || a.debugDifficulty - b.debugDifficulty || a.code - b.code,
  );
  return {
    chosen: ranking[0].key,
    code: ranking[0].code,
    location: HEADER_GENERATION_LOCATION,
    sortKeys: ['configScatter asc', 'debugDifficulty asc'],
    ranking,
    rejectedDual: { key: 'dual', ...HEADER_LOCATION_OPTIONS.dual },
  };
}

// 题目要求三个结论误差不超过两成：常量与公式目标值之间用 ±20% 容差带校验。
export function withinTolerance(actual, expected, tolerance = 0.2) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= tolerance + 1e-12;
}

// 由配置变更间隔推导预检缓存时长：取间隔的 safetyRatio 分之一，并受 cap 约束；
// 保证 maxAge 严格短于变更间隔（safetyRatio >= 2）。
export function derivePreflightMaxAge({
  changeIntervalSeconds = CORS_CONFIG_CHANGE_INTERVAL_SECONDS,
  safetyRatio = PREFLIGHT_CACHE_SAFETY_RATIO,
  capSeconds = PREFLIGHT_MAX_AGE_CAP_SECONDS,
} = {}) {
  if (!Number.isFinite(changeIntervalSeconds) || changeIntervalSeconds <= 0) {
    throw new RangeError('changeIntervalSeconds 必须是正数秒');
  }
  if (!Number.isFinite(safetyRatio) || safetyRatio < 2) {
    throw new RangeError('safetyRatio 至少为 2，才能保证缓存短于变更间隔');
  }
  return Math.min(capSeconds, Math.floor(changeIntervalSeconds / safetyRatio));
}

// 预检（OPTIONS）响应头。与 headers() 的分工：这里是预检专用，
// 带 Allow-Headers 与 Access-Control-Max-Age；纯函数，同输入同输出（重放一致）。
export function preflightHeaders(origin, opts = {}) {
  const {
    allowed = [],
    methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    requestHeaders = [],
    credentials = false,
    maxAgeSeconds = PREFLIGHT_MAX_AGE_SECONDS,
    varyOrigin = true,
  } = opts;
  if (!matchOrigin(origin, allowed)) return {};
  if (!validateConfig({ allowed, credentials }).ok) return {}; // fail-closed：非法配置不出 CORS 头
  // 题目式子：允许来源等于请求来源，且必须在白名单内 -> 回显具体来源。
  const h = {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': methods.join(', '),
  };
  const reqHeaders = [...new Set(
    (requestHeaders ?? []).map((x) => String(x).toLowerCase().trim()).filter(Boolean),
  )];
  if (reqHeaders.length > 0) h['access-control-allow-headers'] = reqHeaders.join(', ');
  h['access-control-max-age'] = String(maxAgeSeconds);
  if (credentials) h['access-control-allow-credentials'] = 'true';
  if (varyOrigin) h.vary = 'Origin';
  return h;
}

// 实际请求（非预检）响应头：回显命中白名单的具体来源 + 凭据标记 + Vary。
// Max-Age 只对预检有意义，不出现在实际响应里（旧测试“带凭据不给 max-age”由此保持成立）。
export function actualResponseHeaders(origin, opts = {}) {
  const { allowed = [], credentials = false, varyOrigin = true } = opts;
  if (!matchOrigin(origin, allowed)) return {};
  if (!validateConfig({ allowed, credentials }).ok) return {};
  const h = { 'access-control-allow-origin': origin };
  if (credentials) h['access-control-allow-credentials'] = 'true';
  if (varyOrigin) h.vary = 'Origin';
  return h;
}

// 把单个请求描述符跑成响应头快照。描述符字段缺省回落到 policy。
// 请求描述符：{ id, method, origin, preflight?, requestHeaders?, credentials?, allowed?, methods? }
export function respondToRequest(req = {}, policy = {}) {
  const origin = req.origin ?? req.headers?.origin ?? null;
  const method = String(req.method ?? 'GET').toUpperCase();
  const isPreflight = req.preflight ?? method === 'OPTIONS';
  const requestHeaders = req.requestHeaders ?? req.headers?.['access-control-request-headers'] ?? [];
  const opts = {
    allowed: req.allowed ?? policy.allowed ?? [],
    methods: req.methods ?? policy.methods,
    credentials: req.credentials ?? policy.credentials ?? false,
    maxAgeSeconds: req.maxAgeSeconds ?? policy.maxAgeSeconds,
    requestHeaders,
  };
  const headersOut = isPreflight
    ? preflightHeaders(origin, opts)
    : actualResponseHeaders(origin, opts);
  return { id: req.id ?? null, method, origin, preflight: isPreflight, headers: headersOut };
}

// 同一批请求整体重放：纯函数、无时间/随机量参与，两次结果必须逐键一致。
export function replayBatch(batch, policy) {
  return (batch ?? []).map((req) => respondToRequest(req, policy));
}

// ---- 头部生成位置：多层组合与重复 CORS 头检测 ----

// 收集各层产出的 Access-Control-* 头字段；同一字段在多层/多值出现即重复头。
export function collectCorsHeaderLines(layers = []) {
  const lines = [];
  for (const layer of layers) {
    for (const [rawName, rawValue] of Object.entries(layer.headers ?? {})) {
      const name = rawName.toLowerCase();
      if (!name.startsWith('access-control-')) continue;
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      for (const value of values) {
        lines.push({ layer: layer.name, name, value: String(value) });
      }
    }
  }
  const byName = new Map();
  for (const line of lines) {
    if (!byName.has(line.name)) byName.set(line.name, []);
    byName.get(line.name).push(line);
  }
  const duplicates = [...byName.entries()]
    .filter(([, ls]) => ls.length > 1)
    .map(([name, ls]) => ({
      name,
      occurrences: ls.length,
      layers: [...new Set(ls.map((l) => l.layer))],
      values: ls.map((l) => l.value),
    }));
  return { lines, duplicates, hasDuplicateCorsHeaders: duplicates.length > 0 };
}

// 采用架构：网关只透传（不产 CORS 头），应用中间件是唯一生产者。
export function singleProducerLayers(appHeaders) {
  return [
    { name: 'gateway-pass-through', headers: {} },
    { name: 'app-cors-middleware', headers: appHeaders },
  ];
}

// 事故架构：网关与应用各写一份 CORS 头。
export function dualProducerLayers(appHeaders, gatewayHeaders) {
  return [
    { name: 'gateway-cors', headers: gatewayHeaders },
    { name: 'app-cors-middleware', headers: appHeaders },
  ];
}

// 接到真实 node:http 的中间件：createCorsMiddleware(policy, appHandler)
// 构造时校验配置，`*` + 凭据直接 fail-fast；OPTIONS 由 CORS 层应答 204。
export function createCorsMiddleware(policy = {}, appHandler) {
  const check = validateConfig({ allowed: policy.allowed ?? [], credentials: policy.credentials ?? false });
  if (!check.ok) {
    throw new Error(`CORS 配置非法：${check.reason}（allowed 含 '*' 时不能启用 credentials）`);
  }
  return function corsMiddleware(req, res) {
    const origin = req.headers.origin ?? null;
    const method = String(req.method ?? 'GET').toUpperCase();
    const isPreflight = method === 'OPTIONS';
    const requestHeaders = String(req.headers['access-control-request-headers'] ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const h = isPreflight
      ? preflightHeaders(origin, { ...policy, requestHeaders })
      : actualResponseHeaders(origin, policy);
    for (const [k, v] of Object.entries(h)) {
      if (v !== undefined) res.setHeader(k, v);
    }
    if (isPreflight) {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (typeof appHandler === 'function') appHandler(req, res);
  };
}

// 三结论的机器可读汇总：供核验脚本/评审直接 import，取值与 artifacts/conclusions.json 一致。
export const CORS_CONCLUSIONS = Object.freeze({
  originMatchRule: {
    id: 'origin-match-rule',
    rule: ORIGIN_MATCH_RULE,
    code: ORIGIN_MATCH_RULE_CODE,
    matchExpression: 'access-control-allow-origin === request.origin && matchOrigin(request.origin, allowedOrigins)',
    wildcardWithCredentials: 'forbidden; echo the concrete matched origin',
    subdomainWildcardMaxLevels: SUBDOMAIN_WILDCARD_MAX_LEVELS,
  },
  preflightMaxAge: {
    id: 'preflight-max-age',
    valueSeconds: PREFLIGHT_MAX_AGE_SECONDS,
    unit: 'second',
    configChangeIntervalSeconds: CORS_CONFIG_CHANGE_INTERVAL_SECONDS,
    safetyRatio: PREFLIGHT_CACHE_SAFETY_RATIO,
    capSeconds: PREFLIGHT_MAX_AGE_CAP_SECONDS,
    formula: 'min(capSeconds, floor(configChangeIntervalSeconds / safetyRatio))',
    constraint: 'valueSeconds < configChangeIntervalSeconds',
    toleranceBand: 0.2,
  },
  headerGenerationLocation: {
    id: 'header-generation-location',
    location: HEADER_GENERATION_LOCATION,
    code: HEADER_LOCATION_CODE,
    chosen: chooseHeaderLocation().chosen,
    scoring: chooseHeaderLocation().ranking.map((r) => ({
      key: r.key, code: r.code, configScatter: r.configScatter, debugDifficulty: r.debugDifficulty,
    })),
    singleProducer: true,
    gatewayMustNotEmitCorsHeaders: true,
  },
  replayDeterminism: {
    sameBatchReplayTwiceIdenticalHeaders: true,
    guarantee: 'header construction is pure — no clock, randomness or IO participates',
  },
});

// 通用别名：核验脚本可用 `import { CONCLUSIONS } from '../src/cors.mjs'` 引入。
export const CONCLUSIONS = CORS_CONCLUSIONS;
