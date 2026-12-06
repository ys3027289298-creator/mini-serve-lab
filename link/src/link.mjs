
// 分页链接：头拼装、相对地址、游标与偏移
export function build(base, { page, perPage, total }, { rel = 'self' } = {}) {
  const pages = perPage > 0 ? Math.ceil(total / perPage) : 1;
  const links = [];
  const url = (p) => `${base}${base.includes('?') ? '&' : '?'}page=${p}&per_page=${perPage}`;
  if (page > 1) links.push({ rel: 'first', url: url(1) }, { rel: 'prev', url: url(page - 1) });
  if (page < pages) links.push({ rel: 'next', url: url(page + 1) }, { rel: 'last', url: url(pages) });
  links.push({ rel: 'self', url: url(page) });
  return { pages, header: links.map((l) => `<${l.url}>; rel="${l.rel}"`).join(', ') };
}

// 游标：下一页靠「上一页末条的键」，不能靠页码
export function cursor(base, lastKey, { limit = 20 } = {}) {
  if (lastKey === null || lastKey === undefined) {
    return { url: `${base}${base.includes('?') ? '&' : '?'}limit=${limit}`, hasCursor: false };
  }
  const sep = base.includes('?') ? '&' : '?';
  return { url: `${base}${sep}cursor=${encodeURIComponent(lastKey)}&limit=${limit}`, hasCursor: true };
}

// 页码越界：超过总页数要夹回最后一页，而不是返回空
export function clampPage(page, pages) {
  if (!(pages > 0)) return 1;
  return Math.max(1, Math.min(pages, page));
}

// 总数：偏移分页要算总数才知道有几页，游标分页可以不返回
export function needsTotal(strategy) {
  return strategy === 'offset';
}

// ===== 公开链接净化：去掉会话参数 =====
//
// 首页/商品链接生成时若把渲染上下文里的会话标识拼进 URL
// （?sid=... 或路径矩阵参数 /products/123;jsessionid=...），
// 比价站会把会话串当成路径/资源标识的一部分：同一商品被当成不同链接，
// 抓取与去重全部失真。对外链接只保留稳定的业务参数。

// 常见会话参数名（大小写不敏感）。匹配规则：精确名单 + 会话命名模式。
export const SESSION_PARAM_NAMES = new Set([
  'sid', 'session', 'sessionid', 'session_id', 'session-id',
  'jsessionid', 'phpsessid', 'phpsessionid', 'connect.sid',
  'jspsessionid', 'asp.net_sessionid', 'aspnetsessionid',
  'csrf_token', '_csrf', 'csrftoken', // 会话级令牌同样不应进入公开链接
]);

export function isSessionParam(name) {
  const key = String(name || '').toLowerCase();
  if (SESSION_PARAM_NAMES.has(key)) return true;
  return /(^|[._-])session([._-]?id)?$/.test(key)
    || /^jsessionid$/.test(key)
    || /^php?sess(id)?$/.test(key)
    || /\.sid$/.test(key);
}

// 剥离路径中的会话矩阵参数：/products/123;jsessionid=ABC -> /products/123
// 只删会话类矩阵段，保留 ;foo=bar 这类业务矩阵参数（极少用，默认不动）。
export function stripPathSession(pathname) {
  return String(pathname || '').replace(/;([^/;]*)/g, (whole, segment) => {
    const name = segment.split('=')[0].trim().toLowerCase();
    return isSessionParam(name) ? '' : whole;
  });
}

// 解析任意形式的 URL（绝对地址或根相对路径），返回 { origin, pathname, searchParams }。
function parseUrl(input, baseOrigin = 'https://public.example') {
  const s = String(input ?? '');
  if (/^https?:\/\//i.test(s)) return new URL(s);
  return new URL(s.startsWith('/') ? s : `/${s}`, baseOrigin);
}

// 从 URL 字符串中移除会话参数；返回 { url, pathname, kept, removed }。
// 保留其余参数（含 cursor/limit/page/per_page 等分页与业务参数），顺序不变。
export function stripSessionParams(input, { baseOrigin } = {}) {
  const u = parseUrl(input, baseOrigin);
  const removed = [];
  const kept = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (isSessionParam(k)) {
      removed.push({ key: k, value: v });
    } else {
      kept.push([k, v]);
    }
  }
  const pathname = stripPathSession(u.pathname);
  const qs = kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const origin = /^https?:\/\//i.test(String(input)) ? u.origin : '';
  const url = `${origin}${pathname}${qs ? `?${qs}` : ''}`;
  return { url, pathname, query: qs, kept: kept.map(([k]) => k), removed };
}

// 生成干净的公开链接：base 可以是 origin 或完整路径；params 为业务参数对象，
// 会话参数即使误传入也会被过滤。返回可直接下发给比价站的 URL。
// base 为根相对路径（/products）时结果仍为根相对；绝对地址则返回绝对地址。
export function canonicalPublicUrl(base, params = {}, { sessionParams = [], baseOrigin = 'https://public.example' } = {}) {
  const raw = String(base ?? '');
  const absolute = /^https?:\/\//i.test(raw);
  const u = absolute ? new URL(raw) : new URL(raw.startsWith('/') ? raw : `/${raw}`, baseOrigin);
  const drop = new Set([...SESSION_PARAM_NAMES, ...sessionParams].map((n) => String(n).toLowerCase()));
  // 先清掉 base 自带的会话参数与路径矩阵会话段
  for (const k of [...u.searchParams.keys()]) {
    if (isSessionParam(k) || drop.has(k.toLowerCase())) u.searchParams.delete(k);
  }
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === '') continue;
    if (isSessionParam(k) || drop.has(String(k).toLowerCase())) continue;
    u.searchParams.set(k, String(v));
  }
  u.pathname = stripPathSession(u.pathname);
  if (absolute) return u.toString();
  const qs = u.searchParams.toString();
  return `${u.pathname}${qs ? `?${qs}` : ''}`;
}
