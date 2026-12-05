
// 跨站防护：令牌生成、双提交、来源校验、精确白名单、回调签名分流、统一决策
//
// 核心口径（对应一次支付回调事故的三条结论）：
// 1. 防护方式由请求发起方（来源类型）决定，而不是由 User-Agent 之类可伪造的字段决定：
//    站内表单/客户端 -> 校验会话令牌；精确命中的可信支付回调 -> 校验签名。
// 2. 例外白名单精确到完整路径（归一化后全等），不做路径前缀匹配，
//    否则与回调共享前缀的内部接口会被一起放行。
// 3. 没有 Origin 头时不一刀切拒绝：用自定义头等佐证判断它是不是浏览器简单请求，
//    有佐证再走令牌校验；无 Origin 且无任何佐证才 fail-closed。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

// HTTP 头名大小写不敏感，先归一化成小写键，否则传进来的 X-Callback-Sig 会查不到
export function normalizeHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (v === undefined || v === null) continue;
    out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

// 路径归一化：去掉 query/fragment，补前导斜杠，去掉根以外的末尾斜杠。
// 只做等价形式归一，比对仍然是“完整路径全等”，不会退化成前缀匹配。
export function normalizePath(path) {
  if (path === null || path === undefined) return '';
  let p = String(path);
  const cut = p.search(/[?#]/);
  if (cut !== -1) p = p.slice(0, cut);
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

// 定长比较：长度不同先返回 false，避免 timingSafeEqual 抛异常，也不提前泄漏长度之外的信息
export function timingSafeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// 容差判定：实测值与参考值的相对误差不超过 ratio（题面要求两成）
export function withinTolerance(actual, reference, ratio = 0.2) {
  if (!Number.isFinite(actual) || !Number.isFinite(reference)) return false;
  if (reference === 0) return actual === 0;
  return Math.abs(actual - reference) / Math.abs(reference) <= ratio + 1e-12;
}

// ---------------------------------------------------------------------------
// 令牌：派生令牌、随机令牌、服务端令牌存储、双提交
// ---------------------------------------------------------------------------

// 用注入的 hash 从 seed 派生令牌（测试用可区分内容的桩 hash）
export function createToken(hash, seed) {
  return hash(String(seed) + '|csrf');
}

// 同步令牌方案的随机令牌：32 字节 -> 64 个十六进制字符
export function generateToken(bytes = 32) {
  return randomBytes(bytes).toString('hex');
}

// 服务端会话令牌存储。同步令牌方案的存储成本就是每个活跃会话存一份令牌，
// 令牌本身只在服务端与表单/客户端之间传递，不依赖 cookie 回传。
export function createTokenStore({ random = () => generateToken() } = {}) {
  const tokens = new Map();
  return {
    // 显式传 token 时用于固定夹具；不传则生成随机令牌
    issue(sessionId, token) {
      const t = typeof token === 'string' && token ? token : random();
      tokens.set(String(sessionId), t);
      return t;
    },
    verify(sessionId, provided) {
      const expected = tokens.get(String(sessionId));
      return Boolean(expected && provided) && timingSafeEqualText(expected, String(provided));
    },
    revoke(sessionId) {
      return tokens.delete(String(sessionId));
    },
    size() {
      return tokens.size;
    },
  };
}

// 双提交：cookie 里的令牌要和请求头里的一致
export function doubleSubmit(cookieToken, headerToken) {
  if (!cookieToken || !headerToken) return { ok: false, reason: 'missing' };
  if (cookieToken.length !== headerToken.length) return { ok: false, reason: 'mismatch' };
  let diff = 0;
  for (let i = 0; i < cookieToken.length; i++) diff |= cookieToken.charCodeAt(i) ^ headerToken.charCodeAt(i);
  return diff === 0 ? { ok: true } : { ok: false, reason: 'mismatch' };
}

// ---------------------------------------------------------------------------
// 来源校验
// ---------------------------------------------------------------------------

// 从 Origin 头取出 host（含端口规则交给 URL），非法来源返回 null
export function parseOriginHost(origin) {
  if (!origin) return null;
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

// 来源校验：同源的才放行，没有来源头的（比如直接请求）按策略处理
export function checkOrigin(origin, host, { allowMissing = false } = {}) {
  if (!origin) return allowMissing ? { ok: true, reason: 'no_origin_allowed' } : { ok: false, reason: 'no_origin' };
  try {
    return new URL(origin).host === host ? { ok: true } : { ok: false, reason: 'cross_origin' };
  } catch { return { ok: false, reason: 'bad_origin' }; }
}

// 缺失 Origin 时的佐证头清单：这些都是浏览器跨站请求无法在简单请求里带上的自定义头
export const DEFAULT_EVIDENCE_HEADERS = [
  'x-requested-with',
  'x-csrf-token',
  'x-csrftoken',
  'x-client-id',
  'x-client-version',
];

// 返回命中的第一个非空佐证头名（小写），没有则 null
export function findCustomEvidence(headers, names = DEFAULT_EVIDENCE_HEADERS) {
  const h = normalizeHeaders(headers);
  for (const name of names) {
    const key = String(name).toLowerCase();
    if (h[key] !== undefined && h[key] !== '') return key;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 方法与精确白名单
// ---------------------------------------------------------------------------

// 只有改变状态的方法需要校验，读方法不该被拦
export function needsProtection(method) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());
}

// 例外：回调类接口不能带令牌，靠签名验证而不是靠令牌。
// 白名单精确到完整路径：归一化后逐条全等。前缀条目（如 '/pay/callback'）
// 不再匹配 '/pay/callback/notify' 或 '/pay/callback/internal/refund'。
export function isExempt(path, exempt = []) {
  const p = normalizePath(path);
  return exempt.some((entry) => normalizePath(entry) === p);
}

// 事故时期的前缀匹配口径（基线旧实现），只用于对照复现：
// 精确相等，或条目去掉末尾斜杠后作为“目录前缀”匹配下一段。
// 它会把共享该前缀的内部接口一并算作例外。
export function isLegacyPrefixExempt(path, prefixes = []) {
  const p = normalizePath(path);
  return prefixes.some((entry) => {
    const base = normalizePath(entry);
    return p === base || p.startsWith(`${base}/`);
  });
}

// 最朴素的 startsWith 前缀口径（比旧实现更宽，连 '/pay/callback-admin' 都命中），
// 仅用于白名单精度的三档对照测量。
export function isNaivePrefixMatch(path, prefixes = []) {
  const p = normalizePath(path);
  return prefixes.some((entry) => p.startsWith(normalizePath(entry)));
}

// ---------------------------------------------------------------------------
// 可信回调签名（HMAC-SHA256，自包含、无外部依赖）
// ---------------------------------------------------------------------------

export const CALLBACK_SIGNATURE_HEADER = 'x-callback-signature';
export const CALLBACK_TIMESTAMP_HEADER = 'x-callback-timestamp';
export const DEFAULT_CALLBACK_SKEW_MS = 5 * 60 * 1000;

// 待签名串：方法 + 完整路径 + 时间戳 + 原始请求体，换行连接。
// 路径用归一化后的完整路径，与白名单、决策用同一份口径。
export function canonicalCallbackString({ method, path, timestamp, body = '' }) {
  return [
    String(method).toUpperCase(),
    normalizePath(path),
    String(timestamp),
    body === null || body === undefined ? '' : String(body),
  ].join('\n');
}

export function signCallbackRequest({ method, path, timestamp, body = '', secret }) {
  if (!secret) throw new Error('signCallbackRequest: secret 必填');
  return createHmac('sha256', String(secret))
    .update(canonicalCallbackString({ method, path, timestamp, body }), 'utf8')
    .digest('hex');
}

// 校验回调签名：先查头，再查时间窗（防重放），最后定长比较签名。
// now 可注入，保证夹具与重放结果确定。
export function verifyCallbackSignature(req, { secret, now = () => Date.now(), maxSkewMs = DEFAULT_CALLBACK_SKEW_MS } = {}) {
  const headers = normalizeHeaders(req.headers);
  const signature = headers[CALLBACK_SIGNATURE_HEADER];
  const timestampRaw = headers[CALLBACK_TIMESTAMP_HEADER];
  if (!signature) return { ok: false, reason: 'signature_missing' };
  if (timestampRaw === undefined || !/^\d+$/.test(String(timestampRaw))) {
    return { ok: false, reason: 'timestamp_missing' };
  }
  const timestamp = Number(timestampRaw);
  if (Math.abs(now() - timestamp) > maxSkewMs) return { ok: false, reason: 'timestamp_stale' };
  const expected = signCallbackRequest({
    method: req.method,
    path: req.path,
    timestamp,
    body: req.body ?? '',
    secret,
  });
  if (!timingSafeEqualText(signature, expected)) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 两种令牌方案的安全性 / 存储成本对照与排序
// ---------------------------------------------------------------------------

export const TOKEN_SCHEME_CHOICE = 'synchronizer-token';

// 固定的安全性属性分（满分 100），每一项都对应一个可核验的机制差异，
// attackBlocks 由 scenario 里对真实校验函数跑攻击矩阵得到，不在这里拍脑袋。
export function compareTokenSchemes({ activeSessions = 10000, tokenChars = 64, attackBlocks = {}, attackTotal = 0 } = {}) {
  const synchronizer = {
    key: 'synchronizer-token',
    label: '同步令牌：服务端会话存令牌，表单/头回传',
    securityScore: 100,
    securityChecks: {
      '256位随机熵': 20,
      常量时间比较: 10,
      服务端保存密钥态: 30,
      令牌绑定服务端会话: 15,
      不受cookie注入子域覆盖影响: 25,
    },
    serverStorageBytes: activeSessions * tokenChars,
    attackBlocked: attackBlocks.synchronizer ?? 0,
    attackTotal,
  };
  const doubleSubmit = {
    key: 'double-submit',
    label: '双重提交：cookie 令牌与请求头令牌相等即可',
    securityScore: 30,
    securityChecks: {
      '256位随机熵': 20,
      常量时间比较: 10,
      服务端保存密钥态: 0,
      令牌绑定服务端会话: 0,
      不受cookie注入子域覆盖影响: 0,
    },
    serverStorageBytes: 0,
    attackBlocked: attackBlocks['double-submit'] ?? 0,
    attackTotal,
  };
  const schemes = [synchronizer, doubleSubmit];
  // 排序口径就是题面的两项：安全性降序，存储成本升序。
  const ranking = [...schemes].sort(
    (a, b) => (b.securityScore - a.securityScore) || (a.serverStorageBytes - b.serverStorageBytes),
  );
  return {
    axes: ['securityScore(高者优)', 'serverStorageBytes(低者优)'],
    schemes,
    ranking: ranking.map((s) => s.key),
    chosen: ranking[0].key,
    // 万级活跃会话下同步令牌的额外存储约 625 KiB（64 字符/会话），
    // 相对于“防护被绕过即失效”的安全差距，这个成本不构成换方案的理由。
    storageNote: `按 ${activeSessions} 个活跃会话、每令牌 ${tokenChars} 字符计，同步令牌服务端存储 ${synchronizer.serverStorageBytes} 字节；双提交为 0（令牌在客户端 cookie 里）。`,
  };
}

// ---------------------------------------------------------------------------
// 统一决策：防护方式由请求发起方（来源类型）决定
// ---------------------------------------------------------------------------

export const ROUTING_BASIS = Object.freeze({
  code: 1,
  key: 'initiator-source-type',
  rule: '按请求发起方分流：精确命中回调完整路径走签名校验；其余写请求走令牌校验；Origin 缺失时用自定义头佐证。User-Agent 等可伪造字段不参与判定。',
});

// 决策码集中管理，测试与核验脚本按同一套码核对
export const DECISION = Object.freeze({
  ALLOW_READ: 'ALLOW_READ',
  ALLOW_SIGNATURE: 'ALLOW_SIGNATURE',
  ALLOW_TOKEN_SAME_ORIGIN: 'ALLOW_TOKEN_SAME_ORIGIN',
  ALLOW_TOKEN_CROSS_ORIGIN: 'ALLOW_TOKEN_CROSS_ORIGIN',
  ALLOW_TOKEN_NO_ORIGIN_EVIDENCE: 'ALLOW_TOKEN_NO_ORIGIN_EVIDENCE',
  DENY_SIGNATURE_MISSING: 'DENY_SIGNATURE_MISSING',
  DENY_TIMESTAMP_MISSING: 'DENY_TIMESTAMP_MISSING',
  DENY_TIMESTAMP_STALE: 'DENY_TIMESTAMP_STALE',
  DENY_SIGNATURE_MISMATCH: 'DENY_SIGNATURE_MISMATCH',
  DENY_TOKEN_MISSING: 'DENY_TOKEN_MISSING',
  DENY_TOKEN_MISMATCH: 'DENY_TOKEN_MISMATCH',
  DENY_TOKEN_INVALID: 'DENY_TOKEN_INVALID',
  DENY_CROSS_ORIGIN_NO_TOKEN: 'DENY_CROSS_ORIGIN_NO_TOKEN',
  DENY_NO_ORIGIN_TOKEN_INVALID: 'DENY_NO_ORIGIN_TOKEN_INVALID',
  DENY_NO_ORIGIN_NO_EVIDENCE: 'DENY_NO_ORIGIN_NO_EVIDENCE',
});

function verdict(allow, code, channel, reason, extra = {}) {
  return { allow, code, channel, reason, ...extra };
}

// 令牌校验：优先用注入的 verifyToken；否则按 tokenScheme 走 tokenStore 或双提交。
// 决策本身保持纯函数：所有外部状态（令牌库、时钟）都由 policy 注入。
function checkRequestToken(provided, req, policy) {
  if (typeof policy.verifyToken === 'function') {
    return policy.verifyToken(provided, req) === true;
  }
  if (policy.tokenScheme === 'double-submit') {
    const cookieToken = policy.cookieToken ?? req.cookieToken ?? null;
    return doubleSubmit(cookieToken, provided).ok;
  }
  if (policy.tokenStore) {
    const sessionId = policy.sessionId ?? req.sessionId;
    return policy.tokenStore.verify(sessionId, provided);
  }
  return false;
}

// 统一入口。
// req: { id?, method, path, headers, body?, token?, sessionId?, userAgent? }
// policy: {
//   host, callbackPaths=[], callbackSecret, evidenceHeaders=[...],
//   tokenScheme='synchronizer-token'|'double-submit',
//   tokenStore?, sessionId?, verifyToken?, cookieToken?,
//   now?, maxSkewMs?,
// }
export function decideCsrf(req, policy = {}) {
  const method = String(req?.method ?? 'GET').toUpperCase();

  // 读方法不拦
  if (!needsProtection(method)) {
    return verdict(true, DECISION.ALLOW_READ, 'read', '读方法不需要 CSRF 防护', { method });
  }

  const headers = normalizeHeaders(req.headers);
  const path = normalizePath(req.path);
  const evidenceHeaders = policy.evidenceHeaders ?? DEFAULT_EVIDENCE_HEADERS;

  // 分流一：精确命中回调完整路径 -> 可信回调通道，只认签名。
  // 白名单命中只是“进入签名通道”的路由条件，不是放行本身；
  // 签名无效（含缺失、过期、篡改）一律拒绝，也不回退到令牌通道。
  if (isExempt(path, policy.callbackPaths ?? [])) {
    const sig = verifyCallbackSignature(
      { method, path, headers, body: req.body ?? '' },
      { secret: policy.callbackSecret, now: policy.now, maxSkewMs: policy.maxSkewMs },
    );
    if (sig.ok) {
      return verdict(true, DECISION.ALLOW_SIGNATURE, 'signature', '回调完整路径精确命中且签名有效', { path });
    }
    const code = `DENY_${sig.reason.toUpperCase()}`;
    return verdict(false, code, 'signature', `回调签名校验失败：${sig.reason}`, { path, signatureReason: sig.reason });
  }

  // 分流二：站内表单 / 自有客户端通道 -> 令牌
  const origin = headers.origin ?? null;
  const originHost = parseOriginHost(origin);
  const host = policy.host ? String(policy.host).toLowerCase() : null;
  const sameHost = Boolean(origin && originHost && host && originHost === host);
  const evidence = findCustomEvidence(headers, evidenceHeaders);
  const providedToken = req.token ?? headers['x-csrf-token'] ?? headers['x-csrftoken'] ?? null;
  const tokenOk = checkRequestToken(providedToken, req, policy);

  if (origin) {
    if (sameHost) {
      if (tokenOk) {
        return verdict(true, DECISION.ALLOW_TOKEN_SAME_ORIGIN, 'synchronizer-token', '同源来源且令牌校验通过', {
          origin, sameHost: true,
        });
      }
      return verdict(
        false,
        providedToken ? DECISION.DENY_TOKEN_MISMATCH : DECISION.DENY_TOKEN_MISSING,
        'token',
        '同源请求令牌缺失或与服务端会话令牌不一致',
        { origin, sameHost: true },
      );
    }
    // 跨源：浏览器跨站伪造请求读不到本站会话令牌；令牌通过才可能放行
    if (tokenOk) {
      return verdict(true, DECISION.ALLOW_TOKEN_CROSS_ORIGIN, 'token', '跨源请求但令牌校验通过', {
        origin, sameHost: false,
      });
    }
    return verdict(false, DECISION.DENY_CROSS_ORIGIN_NO_TOKEN, 'token', '跨源请求且令牌校验失败，按跨站伪造拒绝', {
      origin, sameHost: false,
    });
  }

  // Origin 缺失：不做“缺失即拒绝”的一刀切。
  // 有自定义头佐证说明它不是浏览器跨站简单请求（简单表单带不上自定义头），
  // 此时仍要过令牌校验；没有任何佐证则来源不可判定，fail-closed。
  if (evidence) {
    if (tokenOk) {
      return verdict(
        true,
        DECISION.ALLOW_TOKEN_NO_ORIGIN_EVIDENCE,
        'synchronizer-token',
        `无 Origin 但存在佐证头 ${evidence}，且令牌校验通过`,
        { evidence, originMissing: true },
      );
    }
    return verdict(false, DECISION.DENY_NO_ORIGIN_TOKEN_INVALID, 'token', `无 Origin（佐证头 ${evidence}）但令牌校验失败`, {
      evidence, originMissing: true,
    });
  }
  return verdict(false, DECISION.DENY_NO_ORIGIN_NO_EVIDENCE, 'none', '无 Origin 且无自定义头佐证，来源不可判定', {
    originMissing: true,
  });
}
