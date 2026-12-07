
// 爬虫协议：robots 解析、匹配、优先级、缓存时长
export function parseRobots(text) {
  const groups = [];
  let cur = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (k === "user-agent") { cur = { agent: v.toLowerCase(), rules: [] }; groups.push(cur); }
    else if (cur && (k === "allow" || k === "disallow")) cur.rules.push({ type: k, path: v });
  }
  return groups;
}

// 匹配：最长路径优先，同长度时 allow 优先
export function decide(groups, agent, path) {
  const a = String(agent).toLowerCase();
  const g = groups.find((x) => x.agent === a) ?? groups.find((x) => x.agent === "*");
  if (!g) return { allowed: true, reason: "no_rule" };
  const hits = g.rules.filter((r) => r.path && path.startsWith(r.path));
  if (!hits.length) return { allowed: true, reason: "no_match" };
  hits.sort((x, y) => y.path.length - x.path.length || (x.type === "allow" ? -1 : 1));
  return { allowed: hits[0].type === "allow", by: hits[0].path };
}

// 缓存：robots 也要缓存，但不能缓存太久，否则规则改了生效慢
export function cacheTtl(status, { ok = 3600000, error = 300000 } = {}) {
  return status >= 200 && status < 300 ? ok : error;
}

// 抓取延迟：声明了延迟就要遵守，没声明用默认值
export function delay(groups, agent, { defaultMs = 1000 } = {}) {
  const a = String(agent).toLowerCase();
  const g = groups.find((x) => x.agent === a);
  return { ms: g?.crawlDelay ?? defaultMs };
}
