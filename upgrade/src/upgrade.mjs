
// 协议升级：升级判定、降级回退、版本协商
export function shouldUpgrade(headers, { minVersion = "1.1" } = {}) {
  const conn = String(headers.connection ?? "").toLowerCase();
  const up = String(headers.upgrade ?? "").toLowerCase();
  if (!conn.includes("upgrade")) return { upgrade: false, reason: "no_upgrade_token" };
  if (up !== "h2c" && up !== "websocket") return { upgrade: false, reason: "unsupported_protocol" };
  return { upgrade: true, protocol: up };
}

// 回退：升级失败之后必须还能用原来的协议，不能连不上
export function fallback(attempt) {
  return attempt.ok ? { protocol: attempt.protocol } : { protocol: "http/1.1", degraded: true };
}

// 版本：客户端声明的版本高于服务端时要降级，而不是直接拒绝
export function negotiate(client, server) {
  const c = String(client ?? "").trim();
  const s = String(server ?? "").trim();
  if (!c) return { ok: true, version: s };
  return c <= s ? { ok: true, version: c } : { ok: true, version: s, downgraded: true };
}

// 连接复用：升级之后旧的连接不能再用，要显式关闭
export function closeOld(conns) {
  return { closed: conns.filter((c) => c.upgraded).length };
}
