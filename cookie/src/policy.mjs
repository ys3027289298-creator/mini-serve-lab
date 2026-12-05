
// 会话 Cookie 的整改策略：
// 1) 模式按进入方式分流：站外链接的跨站顶层落地读用 Lax（宽松），
//    真正改变状态的写请求在服务端再核对来源与令牌（收紧）；
// 2) 域统一到可注册顶级域，消除主站与登录子域两份同名 Cookie 的分叉；
// 3) 路径落在业务根 /，依据是“哪些页面需要读到它”，不是哪个接口产生它。
// 写闸门复用仓库里 csrf 模块的原语，保持同一套判定口径。

import crypto from 'node:crypto';
import { parse } from './cookie.mjs';
import { SAME_SITE, SAME_SITE_CODE, apexDomainForHost, registrableDomain } from './jar.mjs';
import { needsProtection, doubleSubmit, checkOrigin } from '../../csrf/src/csrf.mjs';

export const ENTRY_KIND = Object.freeze({
  EXTERNAL_LINK: 'external-link', // 从别的站点（邮件/活动页）跳进来
  INTERNAL_NAV: 'internal-nav',   // 站内跳转
  DIRECT: 'direct',               // 直接输入地址/书签
});

// 本题业务拓扑（保留测试域，避免依赖真实域名）。
export const BUSINESS = Object.freeze({
  apex: 'example.com',
  mainHost: 'www.example.com',
  loginHost: 'login.example.com',
  mobileHost: 'm.example.com',
  apiHost: 'api.example.com',
  // 邮件/活动链接来自独立的营销邮件域（.test 为 RFC 2606 保留测试域），
  // 与业务域 example.com 的可注册域不同，构成真正的跨站进入。
  mailSourceHost: 'mail.newsletter.test',
  externalSourceHost: 'partner.example.net',
  sessionCookieName: 'sid',
  csrfCookieName: 'csrf',
  writerApiPath: '/api/auth/session',
  // 需要读到会话的页面路由（判断 Path 的依据）。
  pageRoutes: [
    '/', '/activity', '/activity/42', '/campaign/spring', '/orders', '/orders/1001',
    '/account', '/account/security', '/login', '/cart', '/checkout', '/search',
    '/help', '/settings', '/notifications',
  ],
});

// 解析“同一串跨站进入”字符串。格式：
//   feedback-entry-v1|source=<来源主机>|target=<目标URL>|campaign=<活动标识>
// 纯函数：同一串永远得到同一个结构，重放不引入随机或时钟。
export function parseEntryString(entry) {
  const text = String(entry ?? '');
  const parts = text.split('|');
  if (parts[0] !== 'feedback-entry-v1') throw new Error(`bad entry string: ${text.slice(0, 40)}`);
  const fields = {};
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=');
    if (i > 0) fields[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1));
  }
  const target = new URL(fields.target);
  return {
    version: 'v1',
    raw: text,
    sourceHost: fields.source || '',
    campaign: fields.campaign || '',
    targetUrl: target.toString(),
    targetHost: target.hostname,
    targetPath: target.pathname,
    targetQuery: target.search,
  };
}

// 规范的跨站进入串（邮件活动链接的等价物）。
export const PRIMARY_ENTRY_STRING = [
  'feedback-entry-v1',
  `source=${BUSINESS.mailSourceHost}`,
  `target=${encodeURIComponent('https://www.example.com/activity?id=42')}`,
  'campaign=spring-2026',
].join('|');

// 进入方式判定。优先信浏览器的 Sec-Fetch-Site；没有信号时按来源站与目标站的可注册域比较。
export function classifyEntry({ secFetchSite, sourceHost, targetHost } = {}) {
  const sf = String(secFetchSite || '').toLowerCase();
  if (sf === 'cross-site') return ENTRY_KIND.EXTERNAL_LINK;
  if (sf === 'same-site' || sf === 'same-origin') return ENTRY_KIND.INTERNAL_NAV;
  if (sf === 'none') return ENTRY_KIND.DIRECT;
  if (!sourceHost) return ENTRY_KIND.DIRECT;
  return registrableDomain(sourceHost) === registrableDomain(targetHost)
    ? ENTRY_KIND.INTERNAL_NAV
    : ENTRY_KIND.EXTERNAL_LINK;
}

// 模式取值：返回该进入方式下会话 Cookie 应采用的 SameSite。
// 产品存在站外邮件入口时，会话 Cookie 的固定属性取 Lax——它同时服务站内跳转；
// 纯站内系统（exposure='same-site-only'，没有任何站外入口）才对所有进入方式用 Strict。
export function modeForEntry(entryKind, { exposure = 'cross-site-entry' } = {}) {
  if (exposure === 'same-site-only') return SAME_SITE.STRICT;
  if (entryKind === ENTRY_KIND.EXTERNAL_LINK) return SAME_SITE.LAX;
  // 站内跳转/直接进入在 Lax 下同样携带；统一一种模式避免同一用户出现两套属性。
  return SAME_SITE.LAX;
}

// 交付配置：三个结论的落点都在这里一处定义，仿真与验证都读它。
export function deliveredCookieOptions({ targetHost = BUSINESS.mainHost } = {}) {
  return {
    name: BUSINESS.sessionCookieName,
    domain: apexDomainForHost(targetHost) || BUSINESS.apex, // 结论二：统一顶级域
    path: '/',                                              // 结论三：业务根
    sameSite: SAME_SITE.LAX,                                 // 结论一：宽松模式
    secure: true,
    httpOnly: true,
  };
}

// 写请求闸门：非安全方法必须通过双提交令牌 + 来源核对。
// req: { method, host, headers: { cookie, 'x-csrf-token', origin } }
// exemptPaths 上的请求（如第三方回调）改走签名验证，不在此闸门放令牌。
export function authorizeWrite(req, { exemptPaths = [] } = {}) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!needsProtection(method)) return { required: false, allowed: true, reasons: [] };
  const path = req.path || new URL(req.url || 'http://x').pathname;
  if (exemptPaths.some((p) => path === p || path.startsWith(p.replace(/\/$/, '') + '/'))) {
    return { required: false, allowed: true, exempt: true, reasons: [] };
  }
  const headers = req.headers || {};
  const cookies = parse(headers.cookie || '');
  const cookieToken = cookies[BUSINESS.csrfCookieName] || null;
  const headerToken = headers['x-csrf-token'] || headers['X-CSRF-Token'] || null;
  const csrf = doubleSubmit(cookieToken, headerToken);
  const origin = checkOrigin(headers.origin || null, req.host, { allowMissing: false });
  const reasons = [];
  if (!csrf.ok) reasons.push(`csrf_${csrf.reason}`);
  if (!origin.ok) reasons.push(`origin_${origin.reason}`);
  return {
    required: true,
    allowed: reasons.length === 0,
    csrf,
    origin,
    reasons,
  };
}

// 读请求的会话判定（服务端视角）：Cookie 头里的 sid 经会话存储 touch。
export function resolveSession(req, sessions) {
  const cookies = parse(req.headers?.cookie || '');
  const sid = cookies[BUSINESS.sessionCookieName] ?? null;
  if (!sid) return { sid: null, user: null };
  const session = sessions.touch(sid);
  return { sid, user: session ? session.userId : null, expired: !session };
}

// 两成误差核对：分母固定为基准值 reference（题目结论对应的期望值），
// |actual-reference|/|reference| <= 0.2 算通过。reference 为 0 时要求 actual 也为 0。
export function relativeError(actual, reference) {
  const a = Number(actual);
  const r = Number(reference);
  if (!Number.isFinite(a) || !Number.isFinite(r)) return Infinity;
  if (r === 0) return a === 0 ? 0 : Infinity;
  return Math.abs(a - r) / Math.abs(r);
}

export function withinTwoTenths(actual, reference, tolerance = 0.2) {
  const error = relativeError(actual, reference);
  return { within: error <= tolerance + 1e-12, error };
}

// 确定性轨迹哈希：重放两次的轨迹应当逐字节同哈希。
export function stableHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export { SAME_SITE_CODE };
