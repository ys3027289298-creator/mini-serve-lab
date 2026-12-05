
// 浏览器 Cookie 容器的最小忠实模型：
// 域匹配（含更具体子域优先）、路径匹配（RFC 6265 5.1.4 口径）、
// SameSite 三种模式在导航/子请求上的携带判定、同名 Cookie 的覆盖与排序。
// 只实现本题链路用到的规则；时钟可注入，核心全部是纯数据运算。

export const SAME_SITE = Object.freeze({
  STRICT: 'Strict',
  LAX: 'Lax',
  NONE: 'None',
});

// 模式的数值编码：Strict=0（最严）、Lax=1（宽松）、None=2（不限制）。
// 三个结论里“模式的取值”用它做可核对的编号，字符串值仍是对外配置。
export const SAME_SITE_CODE = Object.freeze({ Strict: 0, Lax: 1, None: 2 });

// 模拟环境涉及的多标签公共后缀。真实实现应加载 Public Suffix List；
// 这里只放夹具里会用到的几个，保证 example.co.uk 这类域的可注册域判断正确。
const MULTI_LABEL_SUFFIXES = new Set(['co.uk', 'com.cn', 'co.jp', 'com.au', 'co.kr']);

// 取可注册域（eTLD+1 的近似）：www.login.example.com -> example.com；
// www.example.co.uk -> example.co.uk。
export function registrableDomain(host) {
  const h = String(host || '').toLowerCase().split(':')[0].replace(/\.$/, '');
  if (!h) return '';
  const labels = h.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const last2 = labels.slice(-2).join('.');
  if (MULTI_LABEL_SUFFIXES.has(last2) && labels.length >= 3) return labels.slice(-3).join('.');
  return last2;
}

// 由请求主机反推会话 Cookie 应统一到的顶级域归属。
export function apexDomainForHost(host) {
  return registrableDomain(host);
}

// Domain 属性匹配（RFC 6265 5.1.3）。
// hostOnly 的 Cookie（Set-Cookie 没带 Domain）只能精确匹配主机；
// 带 Domain=example.com 的 Cookie 匹配 example.com 及其任意子域。
export function domainMatches(cookie, requestHost) {
  const h = String(requestHost || '').toLowerCase().split(':')[0].replace(/\.$/, '');
  const d = String(cookie.domain || '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  if (!h || !d) return false;
  if (cookie.hostOnly) return h === d;
  return h === d || h.endsWith('.' + d);
}

// 路径匹配（RFC 6265 5.1.4 的等价写法）：
// p=/api 时 q=/api 与 /api/x 命中，/api2 不命中；p=/api/ 时前缀下都命中；p=/ 全命中。
export function pathMatches(cookiePath, requestPath) {
  const p = cookiePath || '/';
  const q = requestPath || '/';
  if (p === q) return true;
  if (!q.startsWith(p)) return false;
  if (p.endsWith('/')) return true;
  return q.charAt(p.length) === '/';
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isSafeMethod(method) {
  return SAFE_METHODS.has(String(method || 'GET').toUpperCase());
}

// SameSite 携带判定。context 取 'same-site' | 'cross-site' | 'direct'。
// direct 指用户直接输入地址/书签等无跨站发起方的顶层导航，Strict/Lax 都携带。
export function sameSiteAllows({ sameSite, method = 'GET', isTopLevelNavigation = false, context = 'same-site' } = {}) {
  const mode = sameSite || SAME_SITE.STRICT;
  if (mode === SAME_SITE.NONE) return true; // 调用方必须同时置 Secure
  if (context === 'direct') return true;
  if (context === 'same-site') return true;
  // 跨站上下文
  if (mode === SAME_SITE.STRICT) return false;
  if (mode === SAME_SITE.LAX) {
    // Lax 只在“跨站顶层导航 + 安全方法”时携带（邮件链接落地正是这一类）。
    return isTopLevelNavigation && isSafeMethod(method);
  }
  return false;
}

// 把浏览器的 Sec-Fetch-Site 信号映射成 SameSite 上下文；缺信号时按页面站与目标站比较。
export function contextFromRequest({ secFetchSite, pageHost, targetHost, isTopLevelNavigation } = {}) {
  const sf = String(secFetchSite || '').toLowerCase();
  if (sf === 'cross-site') return 'cross-site';
  if (sf === 'same-site' || sf === 'same-origin') return 'same-site';
  if (sf === 'none') return 'direct';
  const ref = pageHost || targetHost;
  if (!ref) return 'same-site';
  return registrableDomain(ref) === registrableDomain(targetHost) ? 'same-site' : 'cross-site';
}

function specificity(domain) {
  return String(domain || '').split('.').filter(Boolean).length;
}

// 内存 Cookie 罐。键为 name|domain|path，同名同域同路径的新 Cookie 覆盖旧的
// （事故里“新的同名同域把老的顶掉”就是这条覆盖语义）。
export class CookieJar {
  constructor({ now = () => Date.now() } = {}) {
    this.cookies = new Map();
    this.now = now;
    this._seq = 0;
  }

  static keyOf(c) {
    return `${c.name}\u0000${String(c.domain || '').replace(/^\./, '').toLowerCase()}\u0000${c.path || '/'}`;
  }

  has(c) {
    return this.cookies.has(CookieJar.keyOf(c));
  }

  // 写入一条 Cookie；带 expiresAt 且已过期时按删除处理。返回规范化后的记录。
  set(cookie) {
    const c = {
      name: String(cookie.name),
      value: String(cookie.value ?? ''),
      domain: String(cookie.domain || '').replace(/^\./, '').toLowerCase(),
      path: cookie.path || '/',
      sameSite: cookie.sameSite || SAME_SITE.STRICT,
      secure: !!cookie.secure,
      httpOnly: !!cookie.httpOnly,
      hostOnly: !!cookie.hostOnly || !cookie.domain,
      expiresAt: cookie.expiresAt ?? null,
      seq: cookie.seq ?? ++this._seq,
    };
    if (c.expiresAt != null && c.expiresAt <= this.now()) {
      this.cookies.delete(CookieJar.keyOf(c));
      return null;
    }
    this.cookies.set(CookieJar.keyOf(c), c);
    return c;
  }

  delete(c) {
    return this.cookies.delete(CookieJar.keyOf(c));
  }

  clear() {
    this.cookies.clear();
  }

  size() {
    return this.cookies.size;
  }

  snapshot() {
    return [...this.cookies.values()].map((c) => ({ ...c }));
  }

  // 列出本次请求实际会携带的 Cookie，按浏览器排序口径：路径长者在前，
  // 同路径域更具体（标签更多）者在前，再按写入先后。同名 Cookie 因此把
  // 更具体子域的那份排在最前；服务端 parse 的“重复键先出现优先”取到它。
  forRequest(req = {}) {
    let targetHost = req.host;
    let requestPath = req.path;
    if (req.url) {
      try {
        const u = new URL(req.url);
        targetHost = targetHost || u.hostname;
        requestPath = requestPath || u.pathname;
      } catch { /* 夹具里的 URL 都合法 */ }
    }
    targetHost = targetHost || '';
    requestPath = requestPath || '/';
    const context = req.sameSiteContext || contextFromRequest({
      secFetchSite: req.secFetchSite,
      pageHost: req.pageHost,
      targetHost,
      isTopLevelNavigation: req.isTopLevelNavigation,
    });
    const secure = req.secure !== false;
    const now = this.now();
    const matched = [];
    for (const c of this.cookies.values()) {
      if (c.expiresAt != null && c.expiresAt <= now) continue;
      if (c.secure && !secure) continue;
      if (!domainMatches(c, targetHost)) continue;
      if (!pathMatches(c.path, requestPath)) continue;
      if (!sameSiteAllows({
        sameSite: c.sameSite,
        method: req.method,
        isTopLevelNavigation: !!req.isTopLevelNavigation,
        context,
      })) continue;
      matched.push(c);
    }
    matched.sort((a, b) =>
      (b.path.length - a.path.length)
      || (specificity(b.domain) - specificity(a.domain))
      || (a.seq - b.seq));
    return matched;
  }

  // 拼请求 Cookie 头（只含会携带的那些）。
  cookieHeader(req) {
    return this.forRequest(req).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  // 便捷取值：按服务端解析口径（重复键取最先出现的）取某个名字。
  firstValue(req, name) {
    const c = this.forRequest(req).find((x) => x.name === name);
    return c ? c.value : undefined;
  }
}
