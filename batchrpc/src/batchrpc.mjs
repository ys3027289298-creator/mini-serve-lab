
// 批量请求：子请求路由、部分失败、顺序与并发、响应拼装
export function parseBatch(body) {
  if (!Array.isArray(body)) return { ok: false, reason: 'not_array', items: [] };
  if (body.length > 50) return { ok: false, reason: 'too_many', items: [] };
  const items = body.map((r, i) => {
    if (!r || typeof r.method !== 'string' || typeof r.path !== 'string') {
      return { i, ok: false, reason: 'bad_request' };
    }
    return { i, ok: true, method: r.method.toUpperCase(), path: r.path, body: r.body ?? null, id: r.id ?? null };
  });
  return { ok: true, items };
}

// 只读子请求可以并发，写请求必须按顺序，否则同一条记录的两次写可能乱序
export function plan(items) {
  const reads = items.filter((x) => x.ok && ['GET', 'HEAD'].includes(x.method));
  const writes = items.filter((x) => x.ok && !['GET', 'HEAD'].includes(x.method));
  return { parallel: reads.map((x) => x.i), serial: writes.map((x) => x.i) };
}

// 拼装：单个失败不影响整体，用 per-item 状态码；整体状态按「有没有全失败」定
export function assemble(results) {
  const anyOk = results.some((r) => r.ok);
  const anyFail = results.some((r) => !r.ok);
  const status = !anyOk && anyFail ? 400 : 207;
  return {
    status,
    body: results.map((r) => (r.ok
      ? { id: r.id ?? null, status: r.status ?? 200, body: r.body ?? null }
      : { id: r.id ?? null, status: r.status ?? 400, error: r.reason ?? 'failed' })),
  };
}

// 大小：批量响应可能比单个大很多，超限要截断并告知
export function limit(body, { maxItems = 50 } = {}) {
  if (body.length <= maxItems) return { body, truncated: false };
  return { body: body.slice(0, maxItems), truncated: true, dropped: body.length - maxItems };
}
