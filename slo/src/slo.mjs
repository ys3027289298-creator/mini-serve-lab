
// 服务等级：错误预算、燃烧率、多窗口、告警判定
export function budget(total, errors) {
  const allowed = total * (1 - 0.999);
  return { allowed, used: errors, left: Math.max(0, allowed - errors), ratio: errors / Math.max(1, allowed) };
}

// 燃烧率：短窗口烧得快说明突发故障，长窗口烧得慢说明慢性劣化
export function burn(errorRate, target = 0.999) {
  const allowedRate = 1 - target;
  return allowedRate > 0 ? errorRate / allowedRate : Infinity;
}

// 多窗口：短窗和长窗都要超阈值才告警，只看短窗会误报，只看长窗会漏
export function alert(windows) {
  const hit = windows.filter((w) => w.burn >= w.threshold);
  return { fire: hit.length >= 2, windows: hit.map((w) => w.name) };
}

// 剩余时间：按当前燃烧率推算预算耗尽的时间
export function timeToExhaust(total, errors, windowMs, target = 0.999) {
  const allowed = total * (1 - target);
  const left = allowed - errors;
  if (left <= 0) return { exhausted: true, ms: 0 };
  const rate = errors / windowMs;
  return { exhausted: false, ms: rate > 0 ? left / rate : Infinity };
}
