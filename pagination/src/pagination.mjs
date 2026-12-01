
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

// ============================================================================
// 复合游标：排序键是创建时间（秒级），同一秒可能有多条；用自增 id 做二级键，
// (created_at, id) 组成全序，游标在任何数据分布下都不重不漏。
// 对应 SQL：ORDER BY created_at, id（DESC 时两键都反向），索引 (created_at, id)，
// 翻页走索引定位，不再像 offset 那样先扫过前 N 页的行再丢弃。
// ============================================================================

// 两个键的字段宽度（十进制位数上界）。游标长度上界只由这两个宽度决定，与行数无关。
export const TIME_KEY_DIGITS = 10; // created_at 存 Unix 秒：uint32 秒宽 10 位，可覆盖到 2106 年
export const ID_KEY_DIGITS = 19; // 自增主键按 BIGINT 有符号宽度：最大 9223372036854775807，19 位
// 部分网关/代理会截断过长的查询参数或游标头，按 64 字符作为编码设计线（留足余量）。
export const GATEWAY_CURSOR_SAFE_LENGTH = 64;

// 把任意宽度的非负整数键规范成十进制字符串。19 位 id 超过 Number.MAX_SAFE_INTEGER，
// 所以比较按十进制串进行，避免大 id 精度丢失；常规 number 入参行为不变。
export function toDecimalKey(value) {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new TypeError(`排序键必须是非负整数，收到 ${String(value)}`);
    }
    return String(value);
  }
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) throw new TypeError(`排序键必须是十进制非负整数，收到 ${s}`);
  return s.replace(/^0+(?=\d)/, '') || '0';
}

// 非负十进制整数比较：位数多的更大，位数相同按字典序。
export function compareDecimalKey(a, b) {
  const x = toDecimalKey(a);
  const y = toDecimalKey(b);
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

// 复合键 (time, id) 的遍历序比较。direction='desc' 对应 ORDER BY t DESC, id DESC，
// 整体取反；返回 -1/0/1，语义与数组排序 comparator 一致。
export function compareKeysetKey(a, b, direction = 'asc') {
  const c = compareDecimalKey(a[0], b[0]) || compareDecimalKey(a[1], b[1]);
  return direction === 'desc' ? -c : c;
}

// 游标编码：把排序键与二级 id 拼成 "时间:id" 再做 base64url（无填充）。
// 载荷里只有数字和一个分隔符，解码后可严格校验，不依赖 JSON。
export function encodeKeysetCursor(time, id) {
  const payload = `${toDecimalKey(time)}:${toDecimalKey(id)}`;
  return Buffer.from(payload, 'utf8').toString('base64url');
}

// 解码复合游标；非法或不是复合格式时返回 null（调用方按“从头开始”处理）。
export function decodeKeysetCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length === 0) return null;
  let raw;
  try {
    raw = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const m = /^(\d+):(\d+)$/.exec(raw);
  if (!m) return null;
  return { t: toDecimalKey(m[1]), id: toDecimalKey(m[2]) };
}

// 由字段宽度推出的 base64url 游标长度上界（无填充长度 = ceil(载荷字节数 * 4 / 3)）。
// 默认宽度下载荷最多 10+1+19=30 字节 => 40 字符；即使撞上 64 字符网关截断线也安全。
export function keysetCursorMaxLength({ timeDigits = TIME_KEY_DIGITS, idDigits = ID_KEY_DIGITS } = {}) {
  if (!Number.isInteger(timeDigits) || timeDigits <= 0 || !Number.isInteger(idDigits) || idDigits <= 0) {
    throw new TypeError('字段宽度必须是正整数');
  }
  const payloadBytes = timeDigits + 1 + idDigits; // 一个 ':' 分隔符
  return Math.ceil((payloadBytes * 4) / 3);
}

// 在已按 (time,id) 遍历序排好的 rows 上，二分找到游标之后第一行的下标。
// 游标是上一页最后一行的键；复合键唯一，相等的那一行（边界行）严格排除，
// 所以页与页之间不重叠、不留缝。游标行为空或非法时返回 0（第一页）。
export function keysetSeekIndex(rows, cursor, {
  timeOf = (r) => r.createdAt,
  idOf = (r) => r.id,
  direction = 'asc',
} = {}) {
  const dir = direction === 'desc' ? 'desc' : 'asc';
  const cur = decodeKeysetCursor(cursor);
  if (!cur) return 0;
  const target = [cur.t, cur.id];
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const key = [timeOf(rows[mid]), idOf(rows[mid])];
    if (compareKeysetKey(key, target, dir) > 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// 复合游标分页。rows 必须已经按请求方向的 (time, id) 排好（数据库里就是 ORDER BY + 索引）。
// 返回的 next 是本页最后一行的复合游标，作为下一页的 after；最后一页为 null。
export function keysetPage(rows, {
  cursor = null,
  limit = 20,
  direction = 'asc',
  timeOf = (r) => r.createdAt,
  idOf = (r) => r.id,
} = {}) {
  const lim = clampLimit(limit);
  const dir = direction === 'desc' ? 'desc' : 'asc';
  const start = keysetSeekIndex(rows, cursor, { timeOf, idOf, direction: dir });
  const slice = rows.slice(start, start + lim);
  const last = slice[slice.length - 1];
  const next = start + lim < rows.length && last
    ? encodeKeysetCursor(timeOf(last), idOf(last))
    : null;
  return {
    items: slice,
    next,
    index: start, // 本页首行在该快照有序数组中的下标，仅用于校验/估算，不是请求参数
    total: rows.length,
    direction: dir,
  };
}

// 生成对应的 keyset WHERE 片段与参数（字符串形式的大整数参数由驱动按 BIGINT 处理）。
// ASC：(created_at > ? OR (created_at = ? AND id > ?))；DESC 把两个比较符全部反向。
export function keysetWhereClause(cursor, {
  timeColumn = 'created_at',
  idColumn = 'id',
  table = 'items',
  direction = 'asc',
} = {}) {
  const dir = direction === 'desc' ? 'desc' : 'asc';
  const op = dir === 'desc' ? '<' : '>';
  const orderBy = `${timeColumn} ${dir.toUpperCase()}, ${idColumn} ${dir.toUpperCase()}`;
  const indexDdl = `CREATE INDEX idx_${timeColumn}_${idColumn} ON ${table}(${timeColumn}, ${idColumn});`;
  const cur = decodeKeysetCursor(cursor);
  if (!cur) return { where: '', params: [], orderBy, indexDdl };
  return {
    where: `(${timeColumn} ${op} ? OR (${timeColumn} = ? AND ${idColumn} ${op} ?))`,
    params: [cur.t, cur.t, cur.id],
    orderBy,
    indexDdl,
  };
}

// ============================================================================
// 新旧客户端并存期：offset 下线判据。
// 判据是「老客户端（仍走 offset / 旧版本）占活跃请求的比例 <= 阈值」。
// 阈值由发布节奏定：强制更新一个强制窗口内旧版基本被换掉，阈值可以定高；
// 渐进灰度叠加用户升级滞后，长尾衰减慢，阈值必须压低、等更久。
// ============================================================================

export const OFFSET_RETIRE_POLICY = Object.freeze({
  forced: Object.freeze({ maxOldRatio: 0.10, cadence: '强制更新', note: '一个强制更新窗口内旧版清零，残留多为离线设备' }),
  gradual: Object.freeze({ maxOldRatio: 0.01, cadence: '渐进更新', note: '灰度放量加升级滞后，长尾要等到 1% 以下' }),
  mixed: Object.freeze({ maxOldRatio: 0.05, cadence: '节奏未知/混合', note: '没有明确发布节奏时取中间值' }),
});

export function retirementThreshold(cadence = 'mixed') {
  return (OFFSET_RETIRE_POLICY[cadence] || OFFSET_RETIRE_POLICY.mixed).maxOldRatio;
}

// oldClientRatio 取 [0,1]：来自网关按 offset 参数/旧版本号统计的请求占比。
// 边界用 <=：正好降到阈值即满足下线条件。
export function shouldRetireOffset({ oldClientRatio, cadence = 'mixed' } = {}) {
  const threshold = retirementThreshold(cadence);
  const ratio = Number(oldClientRatio);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new TypeError('oldClientRatio 必须是 [0,1] 区间内的比例');
  }
  const known = Boolean(OFFSET_RETIRE_POLICY[cadence]);
  return {
    retire: ratio <= threshold,
    oldClientRatio: ratio,
    threshold,
    cadence: known ? cadence : 'mixed',
  };
}

// ============================================================================
// 跳转到第 N 页：游标只能顺序翻，做不到任意跳页。
// 办法是按主导排序键时间在值域上做线性分位估算，二分定位锚点行，
// 再沿有序结果前后修正到精确页首。估算偏差只由时间分布决定：
// 时间均匀时密度恒定，插值落点只差同秒分组内的几行；
// 时间集中（批量导入/热点时段）时密度陡变，估算会偏出成千上万行，
// 但修正后页内容仍然精确——误差只表现为修正扫描量。
// ============================================================================

function timeValueOf(row, timeOf) {
  const v = Number(timeOf(row));
  if (!Number.isFinite(v)) throw new TypeError('时间键必须能转成有限数值（Unix 秒）');
  return v;
}

// 沿遍历方向找时间轴上的锚点下标：asc 取第一个 t >= tHat，desc 取第一个 t <= tHat。
function lowerBoundTimeIndex(rows, tHat, timeOf, direction) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const t = timeValueOf(rows[mid], timeOf);
    const reached = direction === 'desc' ? t <= tHat : t >= tHat;
    if (reached) hi = mid;
    else lo = mid + 1;
  }
  return Math.min(lo, rows.length - 1);
}

// 估算第 page 页（1 起）页首在快照中的下标与锚点。
export function estimatePageAnchor(rows, {
  page = 1,
  limit = 20,
  direction = 'asc',
  timeOf = (r) => r.createdAt,
} = {}) {
  const lim = clampLimit(limit);
  const p = Number.isInteger(page) && page >= 1 ? page : 1;
  const n = rows.length;
  const targetOffset = (p - 1) * lim;
  if (n === 0) {
    return { page: p, limit: lim, targetOffset: 0, anchorIndex: 0, estimatedTime: null, correctionRows: 0, correctionDirection: 'none' };
  }
  const dir = direction === 'desc' ? 'desc' : 'asc';
  const tFirst = timeValueOf(rows[0], timeOf);
  const tLast = timeValueOf(rows[n - 1], timeOf);
  // 目标偏移占整个有序序列的分位；线性映射到时间值域（desc 时端点天然反向）。
  const fraction = Math.min(1, Math.max(0, targetOffset / Math.max(1, n - 1)));
  const estimatedTime = tFirst + (tLast - tFirst) * fraction;
  const anchorIndex = lowerBoundTimeIndex(rows, estimatedTime, timeOf, dir);
  const correctionRows = Math.abs(anchorIndex - targetOffset);
  const correctionDirection = anchorIndex < targetOffset ? 'forward' : anchorIndex > targetOffset ? 'backward' : 'none';
  return { page: p, limit: lim, targetOffset, anchorIndex, estimatedTime, correctionRows, correctionDirection };
}

// 跳页入口：估算锚点后修正到精确页首，返回的 items 与直接按 offset 切片完全一致。
export function jumpToPage(rows, options = {}) {
  const { page = 1, limit = 20, direction = 'asc', timeOf = (r) => r.createdAt, idOf = (r) => r.id } = options;
  const lim = clampLimit(limit);
  const est = estimatePageAnchor(rows, { page, limit: lim, direction, timeOf });
  const start = Math.min(est.targetOffset, rows.length);
  const slice = rows.slice(start, start + lim);
  const last = slice[slice.length - 1];
  const next = start + lim < rows.length && last
    ? encodeKeysetCursor(timeOf(last), idOf(last))
    : null;
  return {
    page: est.page,
    limit: lim,
    offset: start,
    items: slice,
    next,
    total: rows.length,
    estimate: est,
    // 修正后本页与精确 offset 页一致；correctionRows 是估算偏差带来的额外定位行数。
    exact: start === est.targetOffset || start === rows.length,
  };
}
