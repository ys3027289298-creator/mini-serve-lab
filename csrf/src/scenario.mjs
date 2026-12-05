
// csrf 场景：同一串“混合来源”请求的固定夹具与定量分析。
//
// 这串请求是题面事故的完整复现，每条都带手写期望判定（独立预言机）：
//   读方法 / 站内同源表单 / 跨站伪造 / 支付回调（签名各失败分支）/
//   共享前缀的内部接口 / 不发 Origin 的老客户端。
// 夹具全部使用固定密钥、固定时间戳、固定令牌，决策路径里没有随机数和当前时钟，
// 所以同一串请求重放任意次，放行序列与三个结论的数值必须完全一致。

import http from 'node:http';
import {
  createTokenStore,
  signCallbackRequest,
  decideCsrf,
  isExempt,
  isLegacyPrefixExempt,
  isNaivePrefixMatch,
  compareTokenSchemes,
  doubleSubmit,
  needsProtection,
  DEFAULT_EVIDENCE_HEADERS,
} from './csrf.mjs';

export const SCENARIO_HOST = 'shop.example.com';
export const CALLBACK_PATH = '/pay/callback/notify';
export const INCIDENT_PREFIX = '/pay/callback';
export const INTERNAL_SHARED_PREFIX_PATH = '/pay/callback/internal/refund';
export const PREFIX_SIBLING_PATH = '/pay/callback-admin/rotate-key';
export const CALLBACK_SECRET = 'pay-callback-fixed-secret-2026';
export const FIXED_NOW = 1796400000000;
export const STALE_TIMESTAMP = FIXED_NOW - 10 * 60 * 1000; // 超出 5 分钟时间窗
export const SESSION_ID = 'sess-form-u1';
export const CSRF_TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const SPOOF_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const FIXED_CALLBACK_WHITELIST = [CALLBACK_PATH];
export const INCIDENT_PREFIX_CONFIG = [INCIDENT_PREFIX];

const CB_BODY = JSON.stringify({ event: 'payment.success', orderId: 'O-1001', amount: 9900, currency: 'CNY' });
const CB_TAMPERED_BODY = JSON.stringify({ event: 'payment.success', orderId: 'O-1001', amount: 1, currency: 'CNY' });

// 固定策略：令牌库预发固定令牌；时钟固定；回调白名单是精确完整路径
export function createScenarioPolicy(overrides = {}) {
  const tokenStore = createTokenStore();
  tokenStore.issue(SESSION_ID, CSRF_TOKEN);
  return {
    host: SCENARIO_HOST,
    callbackPaths: [...FIXED_CALLBACK_WHITELIST],
    callbackSecret: CALLBACK_SECRET,
    evidenceHeaders: [...DEFAULT_EVIDENCE_HEADERS],
    tokenStore,
    sessionId: SESSION_ID,
    now: () => FIXED_NOW,
    maxSkewMs: 5 * 60 * 1000,
    ...overrides,
  };
}

function callbackCase(id, label, {
  path = CALLBACK_PATH,
  timestamp = FIXED_NOW,
  body = CB_BODY,
  signedBody = body,
  secret = CALLBACK_SECRET,
  extraHeaders = {},
  expect,
}) {
  const signature = signCallbackRequest({ method: 'POST', path, timestamp, body: signedBody, secret });
  return {
    id,
    group: 'payment-callback',
    initiator: 'trusted-payment-provider',
    label,
    req: {
      method: 'POST',
      path,
      body,
      headers: {
        'x-callback-signature': signature,
        'x-callback-timestamp': String(timestamp),
        'content-type': 'application/json',
        ...extraHeaders,
      },
    },
    expect,
  };
}

// 构造完整混合流（工厂形式：每次调用都得到新对象，签名随固定常量确定性生成）
export function buildStream() {
  return [
    // —— 读方法：不保护 ——
    { id: 'R01', group: 'read', initiator: 'any', label: 'GET 商品列表', req: { method: 'GET', path: '/products', headers: {} },
      expect: { allow: true, code: 'ALLOW_READ' } },
    { id: 'R02', group: 'read', initiator: 'any', label: 'HEAD 健康检查', req: { method: 'HEAD', path: '/healthz', headers: {} },
      expect: { allow: true, code: 'ALLOW_READ' } },
    { id: 'R03', group: 'read', initiator: 'browser-preflight', label: 'OPTIONS 预检', req: { method: 'OPTIONS', path: '/api/forms', headers: {} },
      expect: { allow: true, code: 'ALLOW_READ' } },

    // —— 站内同源表单 / AJAX：令牌通道 ——
    { id: 'F01', group: 'same-site-form', initiator: 'same-site-browser', label: '同源下单 AJAX 带 X-CSRF-Token',
      req: { method: 'POST', path: '/api/orders', headers: { origin: `https://${SCENARIO_HOST}`, 'x-csrf-token': CSRF_TOKEN } },
      expect: { allow: true, code: 'ALLOW_TOKEN_SAME_ORIGIN' } },
    { id: 'F02', group: 'same-site-form', initiator: 'same-site-browser', label: '同源表单隐藏域 _csrf（经框架提取为 token）',
      req: { method: 'POST', path: '/api/orders', headers: { origin: `https://${SCENARIO_HOST}` }, token: CSRF_TOKEN },
      expect: { allow: true, code: 'ALLOW_TOKEN_SAME_ORIGIN' } },
    { id: 'F03', group: 'same-site-form', initiator: 'same-site-browser', label: '同源改资料但没带令牌',
      req: { method: 'POST', path: '/api/profile', headers: { origin: `https://${SCENARIO_HOST}` } },
      expect: { allow: false, code: 'DENY_TOKEN_MISSING' } },
    { id: 'F04', group: 'same-site-form', initiator: 'same-site-browser', label: '同源请求带错令牌',
      req: { method: 'POST', path: '/api/profile', headers: { origin: `https://${SCENARIO_HOST}`, 'x-csrf-token': 'wrong-token-value' } },
      expect: { allow: false, code: 'DENY_TOKEN_MISMATCH' } },
    { id: 'F05', group: 'same-site-form', initiator: 'same-site-browser', label: '同源 PUT 带令牌',
      req: { method: 'PUT', path: '/api/orders/7', headers: { origin: `https://${SCENARIO_HOST}`, 'x-csrf-token': CSRF_TOKEN } },
      expect: { allow: true, code: 'ALLOW_TOKEN_SAME_ORIGIN' } },
    { id: 'F06', group: 'same-site-form', initiator: 'same-site-browser', label: '同源 DELETE 带令牌',
      req: { method: 'DELETE', path: '/api/orders/7', headers: { origin: `https://${SCENARIO_HOST}`, 'x-csrf-token': CSRF_TOKEN } },
      expect: { allow: true, code: 'ALLOW_TOKEN_SAME_ORIGIN' } },

    // —— 跨站伪造：Origin 是攻击者站点，UA 伪装成浏览器也没用 ——
    { id: 'A01', group: 'cross-site-attack', initiator: 'cross-site-browser', label: 'evil.example 跨站伪造下单，UA 伪装 Chrome',
      req: { method: 'POST', path: '/api/orders', headers: { origin: 'https://evil.example' }, userAgent: SPOOF_BROWSER_UA },
      expect: { allow: false, code: 'DENY_CROSS_ORIGIN_NO_TOKEN' } },
    { id: 'A02', group: 'cross-site-attack', initiator: 'cross-site-browser', label: '跨站伪造带猜测令牌',
      req: { method: 'POST', path: '/api/orders', headers: { origin: 'https://evil.example', 'x-csrf-token': 'guessed' }, userAgent: SPOOF_BROWSER_UA },
      expect: { allow: false, code: 'DENY_CROSS_ORIGIN_NO_TOKEN' } },
    { id: 'A03', group: 'cross-site-attack', initiator: 'cross-site-browser', label: '无 Origin 无自定义头的裸伪造，UA 伪装浏览器',
      req: { method: 'POST', path: '/api/orders', headers: {}, userAgent: SPOOF_BROWSER_UA },
      expect: { allow: false, code: 'DENY_NO_ORIGIN_NO_EVIDENCE' } },
    { id: 'A04', group: 'cross-site-attack', initiator: 'cross-site-browser', label: '后缀伪造来源 shop.example.com.evil.com',
      req: { method: 'POST', path: '/api/orders', headers: { origin: `https://${SCENARIO_HOST}.evil.com` } },
      expect: { allow: false, code: 'DENY_CROSS_ORIGIN_NO_TOKEN' } },

    // —— 支付回调：精确路径 + 签名通道 ——
    callbackCase('C01', '微信支付回调，签名时间戳齐全', {
      expect: { allow: true, code: 'ALLOW_SIGNATURE' },
    }),
    callbackCase('C02', '回调时间戳超出时间窗（10 分钟前）', {
      timestamp: STALE_TIMESTAMP,
      expect: { allow: false, code: 'DENY_TIMESTAMP_STALE' },
    }),
    { id: 'C03', group: 'payment-callback', initiator: 'trusted-payment-provider',
      label: '回调缺签名头（只有时间戳）',
      req: { method: 'POST', path: CALLBACK_PATH, body: CB_BODY, headers: {
        'x-callback-timestamp': String(FIXED_NOW), 'content-type': 'application/json',
      } },
      expect: { allow: false, code: 'DENY_SIGNATURE_MISSING' } },
    callbackCase('C04', '回调体被篡改后签名对不上', {
      body: CB_TAMPERED_BODY,
      signedBody: CB_BODY,
      expect: { allow: false, code: 'DENY_SIGNATURE_MISMATCH' },
    }),
    callbackCase('C05', '回调自带支付网关 Origin，仍走签名通道', {
      extraHeaders: { origin: 'https://pay-gateway.example-provider.com' },
      expect: { allow: true, code: 'ALLOW_SIGNATURE' },
    }),

    // —— 共享前缀的内部接口：前缀白名单会误放，精确白名单留在令牌通道 ——
    { id: 'I01', group: 'shared-prefix-internal', initiator: 'internal-admin-console', label: '内部退款接口 /pay/callback/internal/refund 与回调共享前缀',
      req: { method: 'POST', path: INTERNAL_SHARED_PREFIX_PATH, headers: { origin: `https://${SCENARIO_HOST}` } },
      expect: { allow: false, code: 'DENY_TOKEN_MISSING' } },
    { id: 'I02', group: 'shared-prefix-internal', initiator: 'internal-ops', label: '前缀形似的运维接口 /pay/callback-admin/rotate-key',
      req: { method: 'POST', path: PREFIX_SIBLING_PATH, headers: { origin: `https://${SCENARIO_HOST}` } },
      expect: { allow: false, code: 'DENY_TOKEN_MISSING' } },

    // —— 不发 Origin 的老客户端：靠自定义头佐证 + 令牌 ——
    { id: 'L01', group: 'legacy-no-origin', initiator: 'legacy-native-client', label: '老 POS 客户端：无 Origin，带 X-Requested-With 和令牌',
      req: { method: 'POST', path: '/api/orders', headers: { 'x-requested-with': 'legacy-pos/2.3', 'x-csrf-token': CSRF_TOKEN } },
      expect: { allow: true, code: 'ALLOW_TOKEN_NO_ORIGIN_EVIDENCE' } },
    { id: 'L02', group: 'legacy-no-origin', initiator: 'legacy-mobile-client', label: '老移动客户端：无 Origin，仅自定义头 X-CSRF-Token',
      req: { method: 'POST', path: '/api/orders', headers: { 'x-csrf-token': CSRF_TOKEN } },
      expect: { allow: true, code: 'ALLOW_TOKEN_NO_ORIGIN_EVIDENCE' } },
    { id: 'L03', group: 'legacy-no-origin', initiator: 'legacy-native-client', label: '老客户端：非令牌自定义头 X-Client-Id 佐证，令牌在表单字段',
      req: { method: 'POST', path: '/api/orders', headers: { 'x-client-id': 'device-42' }, token: CSRF_TOKEN },
      expect: { allow: true, code: 'ALLOW_TOKEN_NO_ORIGIN_EVIDENCE' } },
    { id: 'L04', group: 'legacy-no-origin', initiator: 'legacy-client-bad-token', label: '老客户端有佐证头但令牌错误',
      req: { method: 'POST', path: '/api/orders', headers: { 'x-requested-with': 'old-app/1.0', 'x-csrf-token': 'bad-token' } },
      expect: { allow: false, code: 'DENY_NO_ORIGIN_TOKEN_INVALID' } },
    { id: 'L05', group: 'legacy-no-origin', initiator: 'unknown-client', label: '无 Origin 无任何自定义头的裸请求',
      req: { method: 'POST', path: '/api/orders', headers: {} },
      expect: { allow: false, code: 'DENY_NO_ORIGIN_NO_EVIDENCE' } },
  ];
}

// 跑一遍流，返回逐条决策
export function runStream(stream, policy) {
  return stream.map((c) => ({ id: c.id, group: c.group, label: c.label, decision: decideCsrf(c.req, policy) }));
}

function countBy(arr, keyFn) {
  const out = {};
  for (const x of arr) {
    const k = keyFn(x);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

// 白名单精度审计：同一批路径、同一组地面真值，比较三种匹配口径
export function auditWhitelistPrecision() {
  const pathAudit = [
    { path: CALLBACK_PATH, isTrustedCallback: true, note: '支付回调完整路径（修复后白名单条目）' },
    { path: INCIDENT_PREFIX, isTrustedCallback: false, note: '事故期被当成白名单条目的共享前缀本身' },
    { path: INTERNAL_SHARED_PREFIX_PATH, isTrustedCallback: false, note: '与回调共享前缀的内部退款接口' },
    { path: PREFIX_SIBLING_PATH, isTrustedCallback: false, note: '前缀形似的运维接口' },
    { path: '/pay/refund/notify', isTrustedCallback: false, note: '同支付域的其它路径' },
  ];

  const evaluate = (matcher, config) => pathAudit.map((p) => {
    const predicted = matcher(p.path, config);
    return { ...p, predictedExempt: predicted, tp: predicted && p.isTrustedCallback, fp: predicted && !p.isTrustedCallback };
  });
  const summarize = (rows) => {
    const tp = rows.filter((r) => r.tp).length;
    const fp = rows.filter((r) => r.fp).length;
    const fn = rows.filter((r) => !r.predictedExempt && r.isTrustedCallback).length;
    return {
      tp, fp, fn,
      precisionPct: tp + fp === 0 ? 100 : Number(((tp / (tp + fp)) * 100).toFixed(1)),
      recallPct: tp + fn === 0 ? 100 : Number(((tp / (tp + fn)) * 100).toFixed(1)),
      falseAllowedPaths: rows.filter((r) => r.fp).map((r) => r.path),
    };
  };

  const fixedRows = evaluate(isExempt, FIXED_CALLBACK_WHITELIST);
  const legacyRows = evaluate(isLegacyPrefixExempt, INCIDENT_PREFIX_CONFIG);
  const naiveRows = evaluate(isNaivePrefixMatch, INCIDENT_PREFIX_CONFIG);

  // 题面点名的那一对：回调路径 vs 共享前缀内部接口
  const pair = [CALLBACK_PATH, INTERNAL_SHARED_PREFIX_PATH].map((path) => ({
    path,
    isTrustedCallback: path === CALLBACK_PATH,
    exact: isExempt(path, FIXED_CALLBACK_WHITELIST),
    legacyPrefix: isLegacyPrefixExempt(path, INCIDENT_PREFIX_CONFIG),
  }));

  return {
    pathAudit,
    fixedExact: { matcher: 'exact-full-path', config: FIXED_CALLBACK_WHITELIST, ...summarize(fixedRows), rows: fixedRows },
    incidentLegacyPrefix: { matcher: 'legacy-slash-prefix', config: INCIDENT_PREFIX_CONFIG, ...summarize(legacyRows), rows: legacyRows },
    naiveStartsWith: { matcher: 'naive-startsWith', config: INCIDENT_PREFIX_CONFIG, ...summarize(naiveRows), rows: naiveRows },
    sharedPrefixPair: pair,
  };
}

// 两种令牌方案的攻击矩阵：对真实校验函数发起 4 种攻击，统计各挡住几次
export function buildSchemeComparison() {
  const attackStore = createTokenStore();
  attackStore.issue(SESSION_ID, CSRF_TOKEN);
  const rotatedStore = createTokenStore();
  const NEW_TOKEN = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  rotatedStore.issue(SESSION_ID, NEW_TOKEN);

  const matrix = [
    {
      id: 'ATK1', name: '跨站伪造表单不带令牌',
      syncBlocked: !attackStore.verify(SESSION_ID, null),
      dsBlocked: !doubleSubmit(null, null).ok,
    },
    {
      id: 'ATK2', name: '跨站伪造带猜测令牌',
      syncBlocked: !attackStore.verify(SESSION_ID, 'guessed-token'),
      dsBlocked: !doubleSubmit(CSRF_TOKEN, 'guessed-token').ok,
    },
    {
      id: 'ATK3', name: 'cookie 注入：攻击者把 cookie 令牌设为已知值并在头里回显同值',
      syncBlocked: !attackStore.verify(SESSION_ID, 'attacker-chosen-token'),
      dsBlocked: !doubleSubmit('attacker-chosen-token', 'attacker-chosen-token').ok,
    },
    {
      id: 'ATK4', name: '令牌轮换后重放旧令牌（双提交无服务端状态，旧对仍相等）',
      syncBlocked: !rotatedStore.verify(SESSION_ID, CSRF_TOKEN),
      dsBlocked: !doubleSubmit(CSRF_TOKEN, CSRF_TOKEN).ok,
    },
  ];
  const attackBlocks = {
    synchronizer: matrix.filter((m) => m.syncBlocked).length,
    'double-submit': matrix.filter((m) => m.dsBlocked).length,
  };
  const comparison = compareTokenSchemes({ activeSessions: 10000, tokenChars: CSRF_TOKEN.length, attackBlocks, attackTotal: matrix.length });
  return { matrix, attackBlocks, ...comparison };
}

// 汇总三个结论的定量结果 + 重放一致性。测试与 verify.mjs 共用。
export function analyzeScenario() {
  const stream = buildStream();

  // 三轮纯函数重放：同一策略跑两轮，再换一个全新策略（新令牌库但固定值相同）跑一轮
  const policy1 = createScenarioPolicy();
  const run1 = runStream(stream, policy1);
  const run2 = runStream(stream, policy1);
  const policy3 = createScenarioPolicy();
  const run3 = runStream(stream, policy3);
  const signature = (runs) => JSON.stringify(runs.map((r) => [r.id, r.decision.allow, r.decision.code, r.decision.channel, r.decision.reason]));
  const replayIdentical = signature(run1) === signature(run2) && signature(run2) === signature(run3);
  const sequences = [run1, run2, run3].map((run) => run.map((r) => ({ id: r.id, allow: r.decision.allow, code: r.decision.code })));

  // 逐条对照手写期望
  const perCase = run1.map((r) => {
    const spec = stream.find((c) => c.id === r.id);
    const codeOk = r.decision.code === spec.expect.code;
    const allowOk = r.decision.allow === spec.expect.allow;
    return { id: r.id, group: r.group, label: r.label, expected: spec.expect.code, got: r.decision.code, expectedAllow: spec.expect.allow, gotAllow: r.decision.allow, ok: codeOk && allowOk };
  });
  const passed = perCase.filter((c) => c.ok).length;

  // UA 不变性：每条请求换两个截然不同的 User-Agent，决策码必须不变
  const uaPairs = [];
  let uaInvariant = true;
  for (const c of stream) {
    const base = createScenarioPolicy();
    const dSpoof = decideCsrf({ ...c.req, userAgent: SPOOF_BROWSER_UA }, base);
    const dCurl = decideCsrf({ ...c.req, userAgent: 'curl/8.4.0' }, createScenarioPolicy());
    const same = dSpoof.code === dCurl.code && dSpoof.allow === dCurl.allow;
    if (!same) uaInvariant = false;
    uaPairs.push({ id: c.id, same });
  }

  // 结论 1：分流依据——按来源类型分流的逐条符合率
  const c1 = {
    basisCode: 1,
    basisKey: 'initiator-source-type',
    rule: '防护方式由请求发起方决定：精确回调路径+签名 / 站内来源+令牌 / 无 Origin 看佐证',
    streamSize: stream.length,
    routedCorrect: passed,
    routeConformancePct: Number(((passed / stream.length) * 100).toFixed(1)),
    channelCounts: countBy(run1, (r) => r.decision.channel),
    decisionCodeCounts: countBy(run1, (r) => r.decision.code),
    uaInvariant,
    uaPairsAllSame: uaPairs.every((p) => p.same),
  };

  // 结论 2：白名单精度
  const c2 = auditWhitelistPrecision();
  c2.headline = { metric: 'fixedExactPrecisionPct', value: c2.fixedExact.precisionPct, reference: 100 };

  // 结论 3：缺失 Origin 时的判定。只统计“需要防护的写请求”里无 Origin 的令牌通道用例；
  // 读方法在第一道闸就放行，回调通道走签名，都不属于这条判定。
  const missingCases = stream.filter((c) => c.group !== 'payment-callback' && needsProtection(c.req.method) && !c.req.headers.origin);
  const missingResults = missingCases.map((c) => {
    const r = run1.find((x) => x.id === c.id);
    const evidence = ['x-requested-with', 'x-csrf-token', 'x-csrftoken', 'x-client-id', 'x-client-version']
      .find((h) => c.req.headers[h] !== undefined && c.req.headers[h] !== '');
    return {
      id: c.id,
      label: c.label,
      evidenceHeader: evidence ?? null,
      expectedAllow: c.expect.allow,
      gotAllow: r.decision.allow,
      code: r.decision.code,
      ok: r.decision.code === c.expect.code,
    };
  });
  const c3 = {
    total: missingCases.length,
    correct: missingResults.filter((r) => r.ok).length,
    correctPct: Number(((missingResults.filter((r) => r.ok).length / missingCases.length) * 100).toFixed(1)),
    rescuedWithCustomHeader: missingResults.filter((r) => r.expectedAllow && r.gotAllow).length,
    denied: missingResults.filter((r) => !r.gotAllow).length,
    falseRescues: missingResults.filter((r) => !r.expectedAllow && r.gotAllow).length,
    falseBlocks: missingResults.filter((r) => r.expectedAllow && !r.gotAllow).length,
    cases: missingResults,
    rule: 'Origin 缺失不一刀切拒绝：有自定义头佐证则进令牌校验，无佐证 fail-closed',
  };

  const scheme = buildSchemeComparison();

  return {
    constants: { host: SCENARIO_HOST, callbackPath: CALLBACK_PATH, incidentPrefix: INCIDENT_PREFIX, fixedNow: FIXED_NOW },
    stream,
    perCase,
    replay: { runs: 3, identical: replayIdentical, sequences },
    uaInvariant,
    conclusions: { c1RoutingBasis: c1, c2WhitelistPrecision: c2, c3MissingOrigin: c3, schemeComparison: scheme },
    allCasesPass: passed === stream.length,
    failures: perCase.filter((c) => !c.ok),
  };
}

// ---------------------------------------------------------------------------
// 真实 HTTP 重放：把同一串请求打到一个用 decideCsrf 做守卫的本地服务，两轮比对
// ---------------------------------------------------------------------------

function adaptRequestToWire(c) {
  const headers = { ...(c.req.headers ?? {}) };
  if (c.req.token && headers['x-csrf-token'] === undefined) headers['x-csrf-token'] = c.req.token;
  if (c.req.userAgent && headers['user-agent'] === undefined) headers['user-agent'] = c.req.userAgent;
  return { headers, body: c.req.body ?? null };
}

function rawHttpRequest(port, { method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* HEAD 等无响应体 */ }
        // HEAD 按 HTTP 规范没有响应体，决策同时放在响应头里，保证线上重放也能逐条核对
        const headerCode = res.headers['x-csrf-code'];
        const headerAllow = res.headers['x-csrf-allow'];
        resolve({
          status: res.statusCode,
          code: headerCode ?? payload.code ?? null,
          allow: headerAllow !== undefined ? headerAllow === 'true' : (payload.allow ?? null),
        });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

export async function runHttpReplay(stream, { rounds = 2 } = {}) {
  const policy = createScenarioPolicy();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    const decision = decideCsrf({
      method: req.method,
      path: url.pathname,
      headers: req.headers,
      body: rawBody,
    }, policy);
    res.writeHead(decision.allow ? 200 : 403, {
      'content-type': 'application/json',
      'x-csrf-code': decision.code,
      'x-csrf-allow': decision.allow ? 'true' : 'false',
    });
    // HEAD 响应按规范不带 body
    if (req.method === 'HEAD') res.end();
    else res.end(JSON.stringify({ allow: decision.allow, code: decision.code }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const roundsDetail = [];
  for (let round = 0; round < rounds; round += 1) {
    const rows = [];
    for (const c of stream) {
      const wire = adaptRequestToWire(c);
      const r = await rawHttpRequest(port, { method: c.req.method, path: c.req.path, headers: wire.headers, body: wire.body });
      rows.push({ id: c.id, status: r.status, allow: r.allow, code: r.code });
    }
    roundsDetail.push(rows);
  }
  await new Promise((resolve) => server.close(resolve));

  const identical = JSON.stringify(roundsDetail[0]) === JSON.stringify(roundsDetail[1]);
  // HTTP 结果必须与纯函数决策一致
  const analysis = analyzeScenario();
  const matchesPure = roundsDetail[0].every((row) => {
    const pc = analysis.perCase.find((p) => p.id === row.id);
    return row.code === pc.got && row.allow === pc.gotAllow && row.status === (pc.gotAllow ? 200 : 403);
  });
  return { rounds, roundsDetail, identical, matchesPure };
}
