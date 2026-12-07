
// 废弃标记：版本比较、通知周期、下线判定
export function compare(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// 下线：声明了下线时间且当前已过就拒
export function retired(api, now) {
  if (!api.retireAt) return { retired: false };
  return { retired: now >= api.retireAt, left: api.retireAt - now };
}

// 通知：临近下线要按周期提醒，周期由剩余时长决定
export function notice(api, now) {
  const r = retired(api, now);
  if (r.retired) return { notice: false, reason: "already" };
  const days = r.left / 86400000;
  if (days > 90) return { notice: false };
  return { notice: true, days: Math.ceil(days), level: days > 30 ? "info" : days > 7 ? "warn" : "urgent" };
}

// 头：废弃的接口要在响应头里带上标记，路径不能省
export function header(api) {
  return { Sunset: api.retireAt ? new Date(api.retireAt).toUTCString() : null, Deprecation: "true" };
}
