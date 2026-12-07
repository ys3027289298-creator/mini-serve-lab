
// 追踪片段：父子关系、耗时、采样、属性
export function create(id, parentId, name) {
  return { id, parentId, name, startedAt: 0, endedAt: null, attrs: {} };
}

export function start(span, at) {
  span.startedAt = at;
  return span;
}

export function end(span, at) {
  span.endedAt = at;
  return span;
}

export function duration(span) {
  if (span.endedAt === null) return { open: true, ms: null };
  return { open: false, ms: span.endedAt - span.startedAt };
}

// 采样：按追踪标识做确定性采样，同一个追踪要么全采要么全不采
export function sampled(traceId, rate, { hash } = {}) {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let h = 0;
  for (const c of String(traceId)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 100 < rate * 100;
}

// 关系：子片段的耗时之和应当小于父片段，超出说明有异步泄漏
export function checkParent(parent, children) {
  const d = duration(parent);
  if (d.open) return { ok: true, reason: "open" };
  const sum = children.reduce((a, c) => a + (duration(c).ms ?? 0), 0);
  return { ok: sum <= d.ms, sum, parent: d.ms, overflow: sum - d.ms };
}
