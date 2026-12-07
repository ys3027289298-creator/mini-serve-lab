
// 重定向：链长限制、循环检测、方法保持、相对地址
export function resolve(base, location) {
  if (/^https?:\/\//i.test(location)) return location;
  if (location.startsWith("/")) {
    const m = /^(https?:\/\/[^/]+)/.exec(base);
    return m ? m[1] + location : location;
  }
  return base.replace(/\/[^/]*$/, "/") + location;
}

export function follow(chain, { maxHops = 5 } = {}) {
  const seen = new Set();
  for (let i = 0; i < chain.length; i++) {
    if (i >= maxHops) return { ok: false, reason: "too_many_hops", hops: i };
    if (seen.has(chain[i])) return { ok: false, reason: "loop", at: chain[i] };
    seen.add(chain[i]);
  }
  return { ok: true, hops: chain.length };
}

// 方法：301 和 302 在历史实现里会把 POST 变成 GET，307 和 308 才保持
export function keepMethod(status) {
  return [307, 308].includes(status) ? { keep: true } : { keep: false, becomes: "GET" };
}

// 目标：重定向到外部域之前要校验，否则会被当成开放跳转
export function safeTarget(location, allowedHosts) {
  if (!/^https?:\/\//i.test(location)) return { ok: true, external: false };
  const host = (/^https?:\/\/([^/]+)/.exec(location) ?? [])[1] ?? "";
  return (allowedHosts ?? []).includes(host)
    ? { ok: true, external: true }
    : { ok: false, reason: "open_redirect", host };
}
