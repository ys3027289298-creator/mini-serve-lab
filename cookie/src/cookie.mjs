
// Cookie：属性拼装、解析、SameSite、前缀约束
export function serialize(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  if (opts.expires) parts.push(`Expires=${opts.expires.toUTCString()}`);
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (opts.domain) parts.push(`Domain=${opts.domain}`);
  if (opts.secure) parts.push('Secure');
  if (opts.httpOnly) parts.push('HttpOnly');
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
  return parts.join('; ');
}

export function parse(header) {
  const out = {};
  for (const pair of String(header ?? '').split(';')) {
    const s = pair.trim();
    if (!s) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    const k = s.slice(0, i).trim();
    const v = s.slice(i + 1).trim();
    if (!k || k in out) continue;
    out[k] = decodeURIComponent(v);
  }
  return out;
}

// 前缀约束：__Secure- 必须带 Secure，__Host- 还必须无 Domain 且 Path=/
export function validatePrefix(name, opts = {}) {
  if (name.startsWith('__Secure-')) {
    if (!opts.secure) return { ok: false, reason: 'need_secure' };
  }
  if (name.startsWith('__Host-')) {
    if (!opts.secure) return { ok: false, reason: 'need_secure' };
    if (opts.domain) return { ok: false, reason: 'no_domain' };
    if (opts.path !== '/') return { ok: false, reason: 'path_must_be_root' };
  }
  return { ok: true };
}

// 删除：过期时间设到过去，属性必须与写入时一致否则删不掉
export function remove(name, opts = {}) {
  return serialize(name, '', { ...opts, maxAge: 0 });
}
