
// 题目要求对照的两种会话标识存法：
// A) 不透明会话标识放在浏览器存储（localStorage 等价物），客户端拦截器自动附头；
//    省事，但存储按源隔离，受同源策略约束，跨子域/跨站不能共享。
// B) 签名令牌放在请求头（HMAC 自包含令牌），不被 Cookie 的 SameSite/Domain/Path 约束；
//    跨域可用，但要自己处理过期、刷新、吊销与密钥。
// 两种机制都给出可执行的最小实现，选型分数由下面的确定性矩阵算出来，不写死结论。

import crypto from 'node:crypto';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

// ---------- 方案 A：浏览器存储 + 自动附头 ----------

// 模拟 localStorage：按源（origin）隔离的键值存储。
export function createBrowserStorage() {
  const vault = new Map(); // origin -> Map(key, value)
  return {
    setItem(origin, key, value) {
      if (!vault.has(origin)) vault.set(origin, new Map());
      vault.get(origin).set(key, String(value));
    },
    getItem(origin, key) {
      return vault.get(origin)?.get(key) ?? null;
    },
    removeItem(origin, key) {
      vault.get(origin)?.delete(key);
    },
    clear(origin) {
      vault.delete(origin);
    },
    size(origin) {
      return vault.get(origin)?.size ?? 0;
    },
  };
}

// 客户端请求包装：从“当前页面源”的存储取会话标识并附加到请求头。
// 注意它只能读到页面自身源的存储——这正是同源策略的约束点。
export function createStorageSessionClient(storage, { headerName = 'X-Session-Id', key = 'sid' } = {}) {
  return {
    buildHeaders({ pageOrigin, headers = {} } = {}) {
      const id = storage.getItem(pageOrigin, key);
      if (id) headers[headerName] = id;
      return headers;
    },
    login({ pageOrigin, sessionId }) {
      storage.setItem(pageOrigin, key, sessionId);
    },
    logout({ pageOrigin }) {
      storage.removeItem(pageOrigin, key);
    },
  };
}

// ---------- 方案 B：签名令牌 + 请求头 ----------

function signBody(body, secret) {
  return crypto.createHmac('sha256', secret).update(body).digest();
}

// 签发自包含令牌：base64url(payload).base64url(HMAC-SHA256)。
export function issueSignedToken({ sub, secret, now, ttlMs = 30 * 60_000, jti } = {}) {
  const at = typeof now === 'function' ? now() : now;
  const payload = { sub, iat: at, exp: at + ttlMs, jti: jti ?? `jti-${at}-${crypto.randomBytes(4).toString('hex')}` };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(signBody(body, secret));
  return `${body}.${sig}`;
}

// 验签 + 过期 + 吊销（jti 黑名单）。常量时间比较签名。
export function verifySignedToken(token, { secret, now, revocation = new Set() } = {}) {
  const at = typeof now === 'function' ? now() : now;
  const parts = String(token ?? '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
  const [body, sigB64] = parts;
  let sig;
  try { sig = Buffer.from(sigB64, 'base64url'); } catch { return { ok: false, reason: 'bad_signature' }; }
  const expected = signBody(body, secret);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) {
    return { ok: false, reason: 'bad_signature' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_payload' };
  }
  if (revocation.has(payload.jti)) return { ok: false, reason: 'revoked', payload };
  if (typeof at === 'number' && payload.exp <= at) return { ok: false, reason: 'expired', payload };
  return { ok: true, payload };
}

// 令牌权威：访问令牌 + 刷新令牌 + 刷新/吊销，覆盖题目要求的“自己处理过期与刷新”。
export function createTokenAuthority({ secret = 'cookie-lab-secret', accessTtlMs = 30 * 60_000, refreshTtlMs = 7 * 24 * 3600_000, now = () => Date.now() } = {}) {
  const revoked = new Set();
  let seq = 0;
  const nextJti = (kind) => `${kind}-${++seq}`;
  return {
    issueAccess(sub) {
      return issueSignedToken({ sub, secret, now, ttlMs: accessTtlMs, jti: nextJti('acc') });
    },
    issueRefresh(sub) {
      return issueSignedToken({ sub, secret, now, ttlMs: refreshTtlMs, jti: nextJti('ref') });
    },
    issuePair(sub) {
      return { access: this.issueAccess(sub), refresh: this.issueRefresh(sub) };
    },
    verify(token) {
      return verifySignedToken(token, { secret, now, revocation: revoked });
    },
    // 用未过期的刷新令牌换发新访问令牌；刷新令牌本身不做吊销名单外的状态。
    refresh(refreshToken, sub) {
      const v = verifySignedToken(refreshToken, { secret, now, revocation: revoked });
      if (!v.ok) return { ok: false, reason: v.reason };
      if (v.payload.sub !== sub) return { ok: false, reason: 'subject_mismatch' };
      return { ok: true, access: this.issueAccess(sub) };
    },
    revoke(token) {
      const v = verifySignedToken(token, { secret, now });
      if (v.ok) { revoked.add(v.payload.jti); return true; }
      return false;
    },
    revokedCount() { return revoked.size; },
  };
}

// ---------- 两轴指标：跨站可用性（确定性源×主机矩阵） ----------

export const STORAGE_MATRIX_HOSTS = Object.freeze({
  pageOrigins: ['https://www.example.com', 'https://login.example.com', 'https://m.example.com'],
  apiHosts: ['https://www.example.com', 'https://login.example.com', 'https://api.example.com'],
});

// 在同一组“页面源 × API 主机”矩阵上跑两种机制，统计凭证被携带且被服务端接受的比例。
// A 的会话标识只在登录完成的 login 源存储里（同源隔离）；B 的签名令牌可被任意主机验签。
export function measureStorageUsability({ now = 1700000000000 } = {}) {
  const storage = createBrowserStorage();
  const clientA = createStorageSessionClient(storage);
  const sessionIdA = 'sid-storage-u1';
  clientA.login({ pageOrigin: 'https://login.example.com', sessionId: sessionIdA });
  const serverSessions = new Set([sessionIdA]); // 后端会话存储是共享的，限制只在客户端存储侧

  const authority = createTokenAuthority({ secret: 'cookie-lab-storage-compare', now: () => now });
  const tokenB = authority.issueAccess('u1');

  const rows = [];
  let aAccepted = 0;
  let bAccepted = 0;
  for (const pageOrigin of STORAGE_MATRIX_HOSTS.pageOrigins) {
    for (const apiHost of STORAGE_MATRIX_HOSTS.apiHosts) {
      const headersA = clientA.buildHeaders({ pageOrigin, headers: {} });
      const carriedA = headersA['X-Session-Id'] === sessionIdA;
      const acceptedA = carriedA && serverSessions.has(headersA['X-Session-Id']);

      const headersB = { Authorization: `Bearer ${tokenB}` };
      const verifyB = authority.verify(tokenB);
      const carriedB = Boolean(headersB.Authorization);
      const acceptedB = carriedB && verifyB.ok && verifyB.payload.sub === 'u1';

      if (acceptedA) aAccepted += 1;
      if (acceptedB) bAccepted += 1;
      rows.push({
        pageOrigin: pageOrigin.replace('https://', ''),
        apiHost: apiHost.replace('https://', ''),
        browserStorage: { carried: carriedA, accepted: acceptedA },
        signedToken: { carried: carriedB, accepted: acceptedB },
      });
    }
  }
  const total = rows.length;
  return {
    rows,
    total,
    browserStorage: { accepted: aAccepted, usability: aAccepted / total },
    signedToken: { accepted: bAccepted, usability: bAccepted / total },
  };
}

// ---------- 实现成本模型（显式工程估算，单位：人时；条目与上面的真实机制对应） ----------

export const STORAGE_COST_ITEMS = Object.freeze({
  browserStorage: [
    { id: 'vault', label: '浏览器存储封装与配额/异常处理', hours: 2 },
    { id: 'attach', label: '请求拦截器自动附加标识、401 跳转', hours: 2 },
    { id: 'expiry', label: '客户端过期清理与多标签同步', hours: 3 },
    { id: 'xss', label: '标识可读，需要 CSP 与输出编码防 XSS', hours: 4 },
    { id: 'preflight', label: '自定义头带来的 CORS 预检与 CSRF 边界', hours: 2 },
    { id: 'crossOrigin', label: '跨子域共享需额外 SSO/回种流程', hours: 6 },
  ],
  signedToken: [
    { id: 'signVerify', label: 'HMAC 签发/验签与常量时间比较', hours: 4 },
    { id: 'claims', label: '过期时间、声明校验与时钟偏差', hours: 3 },
    { id: 'refresh', label: '刷新令牌与续期流程', hours: 8 },
    { id: 'revocation', label: '注销/吊销名单或短有效期策略', hours: 6 },
    { id: 'keys', label: '密钥管理与轮换', hours: 5 },
    { id: 'cors', label: '跨域 CORS 放行 Authorization', hours: 3 },
    { id: 'clientStore', label: '客户端令牌存储与自动附加', hours: 3 },
  ],
});

export function costHours(optionId, costOverride) {
  const items = STORAGE_COST_ITEMS[optionId];
  if (costOverride && Object.prototype.hasOwnProperty.call(costOverride, optionId)) {
    return costOverride[optionId];
  }
  return items.reduce((sum, it) => sum + it.hours, 0);
}

export const DEFAULT_RANK_WEIGHTS = Object.freeze({ usability: 0.6, cost: 0.4 });

// 两轴加权排序：跨站可用性越高越好；成本越低越好，归一为 costUtility=1-hours/maxHours。
// 权重显式声明：本题故障主轴是跨站进入，所以可用性权重高于成本。
export function rankStorageOptions(usability, { weights = DEFAULT_RANK_WEIGHTS, costOverride } = {}) {
  const ids = ['browserStorage', 'signedToken'];
  const costs = Object.fromEntries(ids.map((id) => [id, costHours(id, costOverride)]));
  const maxCost = Math.max(...ids.map((id) => costs[id]));
  const ranked = ids.map((id) => {
    const u = usability[id].usability;
    const costUtility = 1 - costs[id] / maxCost;
    const score = weights.usability * u + weights.cost * costUtility;
    return {
      option: id,
      crossSiteUsability: Number(u.toFixed(4)),
      costHours: costs[id],
      costUtility: Number(costUtility.toFixed(4)),
      score: Number(score.toFixed(4)),
    };
  }).sort((a, b) => b.score - a.score || a.option.localeCompare(b.option));
  return { weights: { ...weights }, ranked };
}

// 权重与成本估算的敏感性：在生产权重 ±20% 邻域及更宽区间重算，检查赢家是否稳定。
export function storageSensitivity(usability) {
  const weightGrid = [0.4, 0.48, 0.5, 0.6, 0.72, 0.8].map((w) => {
    const r = rankStorageOptions(usability, { weights: { usability: w, cost: 1 - w } });
    return { usabilityWeight: w, winner: r.ranked[0].option, scores: r.ranked.map((x) => `${x.option}=${x.score}`) };
  });
  // 对成本估算做 ±20% 冲击（两种机制同时按各自扰动，取对 B 最不利的方向：A 成本 -20%，B +20%）。
  const costShock = rankStorageOptions(usability, {
    weights: DEFAULT_RANK_WEIGHTS,
    costOverride: {
      browserStorage: Math.round(costHours('browserStorage') * 0.8),
      signedToken: Math.round(costHours('signedToken') * 1.2),
    },
  });
  const defaultRank = rankStorageOptions(usability);
  const bandWinners = weightGrid.filter((g) => g.usabilityWeight >= 0.48 && g.usabilityWeight <= 0.72).map((g) => g.winner);
  return {
    weightGrid,
    costShockWinner: costShock.ranked[0].option,
    costShockRanked: costShock.ranked,
    productionWinner: defaultRank.ranked[0].option,
    bandStable: bandWinners.every((w) => w === defaultRank.ranked[0].option),
  };
}

// 题目要求“按这两项排序选一个”：返回默认规则下的第一名。
export function chooseStorageOption(usability) {
  const r = rankStorageOptions(usability);
  return { chosen: r.ranked[0].option, ranking: r.ranked, weights: r.weights, sensitivity: storageSensitivity(usability) };
}
