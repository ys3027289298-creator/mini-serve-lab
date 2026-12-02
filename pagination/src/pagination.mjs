
// 分页：offset 与 cursor 两种，越界与编码
export function clampLimit(limit, def = 20, max = 100) {
  if (!Number.isInteger(limit) || limit <= 0) return def;
  return Math.min(limit, max);
}

export function offsetPage(items, { offset = 0, limit = 20 } = {}) {
  const lim = clampLimit(limit);
  const off = Math.max(0, Number.isInteger(offset) ? offset : 0);
  const slice = items.slice(off, off + lim);
  return {
    items: slice,
    next: off + lim < items.length ? off + lim : null,
    total: items.length,
  };
}

// cursor 用上一页最后一条的排序键，避免 offset 在插入时重复/漏项
export function encodeCursor(key) {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}
export function decodeCursor(str) {
  if (!str) return null;
  try { return JSON.parse(Buffer.from(str, 'base64url').toString()); }
  catch { return null; }
}
export function cursorPage(sorted, { cursor = null, limit = 20 } = {}, keyOf = (x) => x.id) {
  const lim = clampLimit(limit);
  const after = decodeCursor(cursor);
  let start = 0;
  if (after !== null) {
    const i = sorted.findIndex((x) => keyOf(x) > after);
    start = i < 0 ? sorted.length : i;
  }
  const slice = sorted.slice(start, start + lim);
  const last = slice[slice.length - 1];
  return {
    items: slice,
    next: start + lim < sorted.length && last ? encodeCursor(keyOf(last)) : null,
    total: sorted.length,
  };
}
