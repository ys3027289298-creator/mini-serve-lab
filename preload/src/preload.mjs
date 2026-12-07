
// 预加载：资源提示、优先级、去重、取消
export function hints(resources, { base = "" } = {}) {
  return resources.map((r) => {
    const href = /^https?:\/\//i.test(r.href) ? r.href : base + r.href;
    return { href, as: r.as ?? null, priority: r.priority ?? "auto" };
  });
}

// 去重：同一个地址只提示一次，重复的提示对浏览器没有额外收益
export function dedupe(list) {
  const seen = new Set();
  return list.filter((h) => {
    const k = `${h.as ?? ""}:${h.href}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// 优先级：首屏必需的用高，下一页的用低，高优先级的数量要限制
export function schedule(list, { highMax = 3 } = {}) {
  const high = list.filter((h) => h.priority === "high").slice(0, highMax);
  const rest = list.filter((h) => !high.includes(h));
  return { high, low: rest, downgraded: list.filter((h) => h.priority === "high").length - high.length };
}

// 取消：用户离开页面或者网络变成按流量计费时，预加载要停
export function shouldStop(ctx) {
  if (ctx.metered) return { stop: true, reason: "metered" };
  if (ctx.hidden) return { stop: true, reason: "hidden" };
  return { stop: false };
}
