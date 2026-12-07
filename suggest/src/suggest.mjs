
// 搜索建议：访问记录聚合成候选。键必须带查询人身份，否则所有人的历史混成一份
const DAY_MS = 24 * 60 * 60 * 1000;
export const WINDOW_MS = 7 * DAY_MS;

// 聚合键：前缀之外必须带查询人，换一个人查同一前缀拿到的候选必须不同
export function buildKey(viewerId, prefix) {
  return `${viewerId}:${prefix}`;
}

// 判据：同一个人重放两次拿到同样的候选，换一个人必须不同
export function keyAcceptance(a, b) {
  const same = buildKey(a.viewer, a.prefix) === buildKey(b.viewer, b.prefix);
  return { replayStable: same, isolated: !same };
}

// 聚合前过滤：人事、财务类记录由业务定敏，敏感数据不进候选池
// 这一层必须在聚合之前，聚合之后再删已经污染过别人的候选
export function scrub(events, isSensitive) {
  const dropped = [];
  const kept = [];
  for (const e of events) {
    if (isSensitive(e)) dropped.push(e);
    else kept.push(e);
  }
  return { kept, dropped, droppedCount: dropped.length };
}

// 窗口：只聚合最近七天的访问记录，和缓存有效期对齐
export function withinWindow(events, now, windowMs = WINDOW_MS) {
  return events.filter((e) => now - e.at <= windowMs);
}

// 按 (查询人, 前缀) 聚合历史访问频次，取前 n 个候选
// 记录形如 { viewer, prefix, target, at, biz }，target 是被查的人
export function aggregate(events, n) {
  const freq = new Map();
  const latest = new Map();
  for (const e of events) {
    const k = buildKey(e.viewer, e.prefix);
    const fk = `${k}→${e.target}`;
    freq.set(fk, (freq.get(fk) ?? 0) + 1);
    if (!latest.has(fk) || e.at > latest.get(fk)) latest.set(fk, e.at);
  }
  const byKey = new Map();
  for (const [fk, count] of freq) {
    const k = fk.slice(0, fk.lastIndexOf('→'));
    const target = fk.slice(fk.lastIndexOf('→') + 1);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ target, count, at: latest.get(fk) });
  }
  const out = new Map();
  for (const [k, list] of byKey) {
    out.set(k, list
      .sort((a, b) => b.count - a.count || b.at - a.at)
      .slice(0, n)
      .map((x) => x.target));
  }
  return out;
}

// 跨用户命中：一次命中返回的候选来自别的查询人的历史，就算一次泄漏
// 错配比例 = 跨用户命中次数 / 总命中次数，键不带身份时这个值大于零，修好后为零
export function crossUserRatio(hits) {
  const total = hits.length;
  const cross = hits.filter((h) => h.viewer !== h.owner).length;
  return { total, cross, ratio: total ? cross / total : 0 };
}

// 预取浪费：平均字节 × 每天前缀数 × 未命中率，未命中的那部分带宽全是浪费
export function prefetchWaste({ avgBytes, prefixesPerDay, missRate }) {
  const bytes = avgBytes * prefixesPerDay * missRate;
  return { wastedBytes: bytes, missRate, usefulRate: Number((1 - missRate).toPrecision(12)) };
}

// 触发策略：打一个字就预取十条，九条用不上。前缀达到最小长度才预取，条数随长度收敛
export function shouldPrefetch(prefix, { minPrefix = 2, max = 10, min = 3 } = {}) {
  const len = String(prefix ?? '').length;
  if (len < minPrefix) return { fire: false, count: 0 };
  const count = Math.max(min, Math.round(max / len));
  return { fire: true, count: Math.min(max, count) };
}
