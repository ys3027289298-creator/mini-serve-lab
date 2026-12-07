
// 白名单：精确与通配匹配、优先级、拒绝理由
export function parse(entries) {
  return (entries ?? []).map((e) => String(e).trim().toLowerCase()).filter(Boolean);
}

// 匹配：通配只在标签位上生效，不能跨段
export function match(pattern, value) {
  const p = String(pattern).toLowerCase().split(".");
  const v = String(value).toLowerCase().split(".");
  if (p.length !== v.length) return false;
  return p.every((seg, i) => seg === "*" || seg === v[i]);
}

export function allows(entries, value) {
  const list = parse(entries);
  const hit = list.find((p) => match(p, value));
  return hit ? { allowed: true, by: hit } : { allowed: false };
}

// 优先级：精确匹配优先于通配，同一层内先声明的优先
export function best(entries, value) {
  const list = parse(entries);
  const hits = list.filter((p) => match(p, value));
  if (!hits.length) return null;
  return hits.sort((a, b) => {
    const sa = a.split(".").filter((x) => x !== "*").length;
    const sb = b.split(".").filter((x) => x !== "*").length;
    return sb - sa;
  })[0];
}

// 拒绝：要说明是没命中还是被显式拒绝，两者的运维动作不同
export function explain(entries, value) {
  const list = parse(entries);
  const deny = list.filter((e) => e.startsWith("!")).map((e) => e.slice(1));
  for (const d of deny) if (match(d, value)) return { allowed: false, reason: "explicit_deny", by: d };
  return allows(entries, value).allowed
    ? { allowed: true }
    : { allowed: false, reason: "not_listed" };
}
