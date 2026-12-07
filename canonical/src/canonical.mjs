
// 规范地址：去噪参数、大小写、默认端口、尾部斜杠
export function normalize(url) {
  let u = String(url ?? "").trim();
  u = u.replace(/^https?:\/\//i, (m) => m.toLowerCase());
  u = u.replace(/:(80|443)(?=\/|$)/, "");
  u = u.replace(/([?&])(utm_[^=&]+|spm|from)=[^&]*/g, "$1");
  u = u.replace(/[?&]$/, "").replace(/\?&/, "?");
  u = u.replace(/\/+$/, "");
  return u;
}

// 大小写：路径区分大小写，主机名不区分
export function lowerHost(url) {
  return String(url ?? "").replace(/^(https?:\/\/)([^/]+)/i, (_, s, h) => s + h.toLowerCase());
}

// 尾部斜杠：目录型地址要不要斜杠由约定定，不能两种都收
export function canonicalSlash(url, { keep = false } = {}) {
  const s = String(url ?? "");
  return keep ? (s.endsWith("/") ? s : s + "/") : s.replace(/\/+$/, "");
}

// 等价：两个地址是否指向同一资源，判重的依据是规范化之后是否相等
export function same(a, b) {
  return normalize(lowerHost(a)) === normalize(lowerHost(b));
}
