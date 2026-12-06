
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

// ===== 游标分页（加固版）：写入顺序复合键 + 显式失效识别 =====
//
// 事故背景：offset 分页在抓取期间有新商品前插时，偏移整体后移，
// 第二页开头的一批商品被跳过（并在后续页重复）。游标分页把
// 「下一页起点」定义为「上一页最后一条的排序键」：
//     start(next) = { p | K(p) > K(last) } 的第一条
// 排序键由数据写入顺序定出，必须唯一且稳定：
//     K(product) = [写入时间(createdAt), 唯一主键(id)]
// 时间相同（同批写入/同毫秒）时由第二排序键 id 决出全序，
// 不能只看时间，也不能用会被业务更新改掉的字段（如 price/updatedAt）当主键。

export const CURSOR_INVALID = 'CURSOR_INVALID';     // 游标里的排序键在当前数据中找不到
export const CURSOR_MALFORMED = 'CURSOR_MALFORMED'; // 游标串无法解码或结构不符

// 商品的写入顺序键：第一键是写入时间，第二键是不可变唯一 id。
// 若表上有单调写入序号 writeSeq（自增/序列），优先用它做第一键，
// 这样即使时钟回拨或同毫秒也严格等于写入顺序。
export function productSortKey(p) {
  const writeTime = p.writeSeq ?? p.createdAt ?? p.created_at ?? p.writeAt ?? 0;
  const unique = p.id ?? p.sku ?? p._id ?? '';
  return [writeTime, unique];
}

// 元组比较：逐段比较，数字按数值、其余按字符串；定长键不会走到长度前缀分支。
// 不能直接用 `a > b`：数组的关系比较会走 ToPrimitive 拼成逗号串，
// [10, 1] 与 [2, 9] 会得到错误顺序。
export function compareSortKey(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

// 按复合键稳定排序，得到唯一全序（键含唯一 id，不存在并列）。
export function sortByKey(rows, keyOf = productSortKey) {
  return [...rows].sort((a, b) => compareSortKey(keyOf(a), keyOf(b)));
}

// 版本化游标信封：不透明串里编码 { v, k }，k 是完整复合排序键。
// 复用 base64url 编解码；v 用于将来键结构演进时区分新旧游标。
export function encodePageCursor(key, version = 2) {
  return encodeCursor({ v: version, k: key });
}

export function decodePageCursor(str) {
  if (typeof str !== 'string' || str.length === 0) return { ok: false, code: CURSOR_MALFORMED };
  const raw = decodeCursor(str);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.k) || raw.k.length === 0) {
    return { ok: false, code: CURSOR_MALFORMED };
  }
  return { ok: true, key: raw.k, version: Number.isInteger(raw.v) ? raw.v : 1 };
}

// 判断游标是否仍然有效：编码的排序键必须能在当前数据中【精确找到】。
// 业务字段变更导致键值变化、或锚点行被删除，都会让精确匹配失败。
export function findCursorAnchor(sorted, key, keyOf = productSortKey) {
  return sorted.findIndex((row) => compareSortKey(keyOf(row), key) === 0);
}

// 严格游标分页。成功返回 { ok:true, items, nextCursor, hasMore, anchorKey }；
// 游标失效返回 { ok:false, error:{ code, message, key? } }，
// 绝不静默从头开始——调用方（抓取任务/HTTP 层）必须显式处理失效。
export function cursorPageStrict(rows, { cursor = null, limit = 20, keyOf = productSortKey } = {}) {
  const lim = clampLimit(limit);
  const sorted = sortByKey(rows, keyOf);

  if (cursor !== null && cursor !== undefined && cursor !== '') {
    const decoded = decodePageCursor(cursor);
    if (!decoded.ok) {
      return {
        ok: false,
        error: { code: decoded.code, message: '游标无法解码或结构不符，不能作为续抓起点' },
      };
    }
    const anchorIdx = findCursorAnchor(sorted, decoded.key, keyOf);
    if (anchorIdx < 0) {
      return {
        ok: false,
        error: {
          code: CURSOR_INVALID,
          message: '游标编码的排序键在当前数据中不存在：排序键对应的业务字段已变更或该行已删除，旧游标失效',
          key: decoded.key,
        },
      };
    }
    return sliceAfter(sorted, anchorIdx + 1, lim, keyOf, decoded.key);
  }

  return sliceAfter(sorted, 0, lim, keyOf, null);
}

function sliceAfter(sorted, start, lim, keyOf, anchorKey) {
  const slice = sorted.slice(start, start + lim);
  const last = slice[slice.length - 1];
  const hasMore = start + lim < sorted.length;
  const nextCursor = hasMore && last ? encodePageCursor(keyOf(last)) : null;
  return { ok: true, items: slice, nextCursor, hasMore, anchorKey };
}
