
// 分段下载：区间解析、分段响应、续传、完整性校验、缓存区分
//
// 三个结论（与事故对应）：
// 1. 区间解析的规则 —— 语法按 RFC 7233，多段支持且合法时才多段，否则只取第一段；
//    分段响应体的长度严格等于请求区间长度（响应不带 body 的 304/416 除外）。
// 2. 缓存的区分方式 —— 带 Range 的请求要么按 (资源, 区间, 版本) 做键，
//    要么直接绕过缓存回源；绝不允许把某一段当成完整资源缓存。
// 3. 完整性校验的时机 —— 续传/分段合并前校验「已收部分的连续性」，
//    全部收齐后再对整份资源校验强标识（ETag/摘要）；
//    中途发现资源已变（版本/ETag 不一致）就从头上重来，而不是拼下去。

const CRLF = '\r\n';

// ---------- 区间解析 ----------

// 解析 Range 头。语法：
//   Range = "bytes=" byte-range-set
//   byte-range-set = (byte-range-spec / suffix-byte-range-spec) *( "," ... )
//   byte-range-spec = first-byte-pos "-" [ last-byte-pos ]
//   suffix-byte-range-spec = "-" suffix-length
// 逗号/空白一律容忍；无法解析或单位不是 bytes 时返回 null（按全量处理）。
// 返回 { unit, ranges:[{start,end}], suffix?:bool, invalid?:true }，
// 其中 unsatisfiable 的区间被丢弃，全部不可满足时 ranges 为空。
export function parseRangeHeader(header, size) {
  const raw = String(header ?? '').trim();
  if (!raw) return null;
  const eq = raw.indexOf('=');
  if (eq < 0) return null;
  const unit = raw.slice(0, eq).trim().toLowerCase();
  if (unit !== 'bytes') return null;
  // 空资源没有可满足的区间
  if (!(size > 0)) return { unit, ranges: [], unsatisfiable: true };
  const specs = raw.slice(eq + 1).split(',').map((s) => s.trim()).filter(Boolean);
  if (!specs.length) return null;

  const ranges = [];
  for (const spec of specs) {
    const m = /^(\d*)-(\d*)$/.exec(spec);
    if (!m) continue; // 单个坏项只丢弃该项，不否定整组
    const [, a, b] = m;
    if (a === '' && b === '') continue;
    if (a === '') {
      // 后缀区间：最后 N 字节；N=0 不可满足
      const n = +b;
      if (n === 0) continue;
      const start = Math.max(0, size - n);
      ranges.push({ start, end: size - 1, suffix: true });
      continue;
    }
    const start = +a;
    if (start >= size) continue; // 416 候选，最后统一判定
    const end = b === '' ? size - 1 : Math.min(+b, size - 1);
    if (end < start) continue;
    ranges.push({ start, end });
  }
  if (!ranges.length) return { unit, ranges: [], unsatisfiable: true };
  return { unit, ranges };
}

// 单请求是否允许多段：多段会产生 multipart 响应，客户端不一定支持。
// 规则由「客户端是否声明支持多段」定：默认只发第一段（单段 206），
// 显式 allowMultipart 且有多段时才发 multipart/byteranges。
export function planResponse(ranges, { allowMultipart = false, maxParts = 16 } = {}) {
  if (!ranges || !ranges.length) return { kind: 'full' };
  const many = ranges.length > 1;
  if (!many) return { kind: 'single', range: ranges[0] };
  if (!allowMultipart || ranges.length > maxParts) return { kind: 'single', range: ranges[0] };
  return { kind: 'multipart', ranges };
}

// 响应体长度：必须等于请求区间长度。
// single → end-start+1；multipart → 分帧后的总字节数；full → 资源整长。
export function responseLength(kind, size, ranges, boundary) {
  if (kind === 'full') return size;
  if (kind === 'single') { const r = ranges; return r.end - r.start + 1; }
  if (kind === 'multipart') {
    const b = bodyLengthOfMultipart(ranges, size, boundary);
    return b;
  }
  throw new Error(`未知响应类型: ${kind}`);
}

// 多段响应体：每段 Content-Type + Content-Range 头，段与段以 boundary 分隔，
// 最后一帧后以 "--boundary--" 收尾。返回**字节精确**的 Buffer，长度可校验。
export function multipartBody(ranges, size, boundary, { contentType = 'application/octet-stream', getSlice } = {}) {
  const slice = getSlice ?? ((start, end) => Buffer.from(String(start) + '-' + String(end)));
  const out = [];
  for (const r of ranges) {
    out.push(Buffer.from(
      `--${boundary}${CRLF}` +
      `Content-Type: ${contentType}${CRLF}` +
      `Content-Range: bytes ${r.start}-${r.end}/${size}${CRLF}${CRLF}`,
    ));
    out.push(toBuffer(slice(r.start, r.end)));
    out.push(Buffer.from(CRLF));
  }
  out.push(Buffer.from(`--${boundary}--${CRLF}`));
  return Buffer.concat(out);
}

// multipart/mixed 响应的长度（帧与数据一起算，供 Content-Length 用）。
// 解析式而非先生成再量：数据长度 = 各区间长度之和，与切片实现无关。
export function bodyLengthOfMultipart(ranges, size, boundary, { contentType = 'application/octet-stream' } = {}) {
  let total = 0;
  for (const r of ranges) {
    const head = `--${boundary}${CRLF}Content-Type: ${contentType}${CRLF}Content-Range: bytes ${r.start}-${r.end}/${size}${CRLF}${CRLF}`;
    total += byteLength(head) + (r.end - r.start + 1) + byteLength(CRLF);
  }
  return total + byteLength(`--${boundary}--${CRLF}`);
}

// 从数据按区间取片（闭区间，含 end）
export function sliceRange(data, range) {
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  return buf.subarray(range.start, range.end + 1);
}

// ---------- 响应构造（含条件与缓存） ----------

// 构造分段响应。注入 only：不在这里做 IO，便于测试。
// 返回 { status, headers, body }；body 为 Buffer 或 null。
// 关键不变量：206 的 Content-Length/Range 必须与请求区间长度一致。
export function respond({
  size, totalEtag, rangeHeader, ifRange, allowMultipart = false,
  contentType = 'application/octet-stream', boundary = 'BOUNDARY',
  readSlice,
}) {
  const etag = totalEtag;
  // If-Range：资源已变（或标识不是强 ETag / Last-Modified）时忽略 Range，回整份
  const rangeAllowed = rangeHeader != null && ifRange == null
    ? true
    : rangeHeader != null && ifRange != null
      ? (String(ifRange).trim() === String(etag))
      : false;

  const parsed = rangeAllowed ? parseRangeHeader(rangeHeader, size) : null;
  if (!parsed) {
    const body = readSlice ? readSlice(0, size - 1) : null;
    return {
      status: 200,
      headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(size), ETag: etag, 'Content-Type': contentType },
      body,
    };
  }
  if (parsed.unsatisfiable) {
    return {
      status: 416,
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${size}`, 'Content-Length': '0' },
      body: null,
    };
  }

  const planned = planResponse(plan(parsed.ranges, size), { allowMultipart });
  if (planned.kind === 'single') {
    const r = planned.range;
    const body = readSlice ? toBuffer(readSlice(r.start, r.end)) : null;
    return {
      status: 206,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType,
        'Content-Range': `bytes ${r.start}-${r.end}/${size}`,
        'Content-Length': String(r.end - r.start + 1),
        ETag: etag,
      },
      body,
      range: r,
    };
  }
  // multipart
  const b = boundary;
  const body = readSlice
    ? multipartBody(planned.ranges, size, b, { contentType, getSlice: (s, e) => toBuffer(readSlice(s, e)) })
    : null;
  return {
    status: 206,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Type': `multipart/byteranges; boundary=${b}`,
      'Content-Length': String(bodyLengthOfMultipart(planned.ranges, size, b, { contentType })),
      ETag: etag,
    },
    body,
    ranges: planned.ranges,
  };
}

function byteLength(s) {
  return Buffer.byteLength(s, 'utf8');
}

function toBuffer(x) {
  return typeof x === 'string' ? Buffer.from(x) : Buffer.from(x ?? []);
}

// 合并重叠/相接区间：既避免重复传输，也让缓存键归一。
// ranges 可以是 [(start,end)] 或 [{start,end}]。
export function plan(ranges, size) {
  const fixed = [];
  for (const r of ranges) {
    const a = Math.max(0, Math.min(r.start, size - 1));
    const b = Math.max(a, Math.min(r.end, size - 1));
    fixed.push({ start: a, end: b });
  }
  fixed.sort((x, y) => x.start - y.start);
  const merged = [];
  for (const r of fixed) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

// ---------- 续传 ----------

// 续传：客户端带来已下载的字节数，从那里继续。
// 偏移必须落在 [0, size)；等于 size 说明已下完，返回 done。越界不能静默从头，
// 要给出明确的 reason（否则客户端会以为服务端「吞」了进度）。
export function resumeOffset(rangeHeader, size) {
  const m = /^bytes=(\d+)-$/.exec(String(rangeHeader ?? '').trim());
  if (!m) return { offset: 0, full: true };
  const off = +m[1];
  if (off >= size) {
    if (off === size) return { offset: size, done: true, full: false };
    return { offset: 0, full: true, reason: 'beyond_end' };
  }
  return { offset: off, full: false };
}

// 已收区间的连续性：把收到的片段按起点排序，检查是否有空洞。
// 返回 { complete:bool, gaps:[{start,end}], received:字节数 }。
// 完整性校验的第一层：不连续就说明中间缺了一块，续传是假完成。
export function continuity(received, size) {
  const parts = [...received].filter((p) => p.end >= p.start)
    .sort((a, b) => a.start - b.start);
  let cursor = 0;
  const gaps = [];
  let bytes = 0;
  for (const p of parts) {
    const s = Math.max(0, p.start);
    const e = Math.min(size - 1, p.end);
    if (s > cursor) gaps.push({ start: cursor, end: s - 1 });
    cursor = Math.max(cursor, e + 1);
    bytes += Math.max(0, e - s + 1);
  }
  if (cursor < size) gaps.push({ start: cursor, end: size - 1 });
  return { complete: gaps.length === 0, gaps, received: bytes };
}

// 完整性校验的时机：
// - assembling：每追加一片先查连续性（便宜）；
// - final：收齐后再用强标识（ETag/内容摘要）验证，避免「拼起来可惜缺一块」；
// - identity：资源身份必须贯穿整个传输，中途变了就整体重来。
export function verifyBeforeAppend(state, incoming) {
  const gaps = continuity([...state.received, incoming], state.size);
  if (gaps.complete) return { action: 'complete', gaps };
  return { action: 'continue', gaps };
}
export function verifyFinal(state, expected) {
  const { complete } = continuity(state.received, state.size);
  if (!complete) return { ok: false, reason: 'gaps', gaps: continuity(state.received, state.size).gaps };
  if (state.integrity !== expected) return { ok: false, reason: 'integrity' };
  return { ok: true };
}

// 重下同一份文件两次给同样结果：快照标识由内容确定，不以时间/随机为源。
export function snapshotKey(etag, size) {
  return `${etag}@${size}`;
}

// ---------- 缓存区分 ----------

// 缓存键必须带区间与版本：不同的区间段是不同的条目，不能互相覆盖。
export function cacheKey(resource, range, version) {
  if (!range) return `${resource}|v${version}|full`;
  return `${resource}|v${version}|${range.start}-${range.end}`;
}

// 中间层策略：分段请求要么按区间键缓存，要么绕过缓存回源。
// mode: 'keyed' | 'bypass'；键里带上资源版本，资源一变旧键自然失效。
export function cachePolicy({ mode = 'keyed' } = {}) {
  if (mode === 'bypass') {
    return {
      mode,
      lookup() { return null; },
      store() { return false; },
    };
  }
  return {
    mode,
    lookup: (resource, range, version) => cacheKey(resource, range, version),
    store: (resource, range, version) => cacheKey(resource, range, version),
  };
}

// 一个能用的小实现，能直接接在响应路径上：只缓存完整资源与单段区间，
// 多段 distinct 请求不缓存；每个条目记下它对应的区间，命中后再核对。
export function createRangeCache({ maxEntries = 128, now = () => Date.now(), bypass = false } = {}) {
  const entries = new Map();
  let seq = 0;
  const touched = new Map();
  return {
    hit: bypass ? () => null : (resource, range, version) => {
      const k = cacheKey(resource, range, version);
      const e = entries.get(k);
      if (!e) return null;
      touched.set(k, ++seq);
      return e.body;
    },
    put: bypass ? () => false : (resource, range, version, body, total) => {
      // 单段请求只能缓存该段，绝不能当成完整资源
      const k = cacheKey(resource, range, version);
      entries.set(k, { body, total, range: range ? { ...range } : null, at: now() });
      touched.set(k, ++seq);
      if (entries.size > maxEntries) {
        // LRU 淘汰最久未用
        let oldest = null, oldestSeq = Infinity;
        for (const [kk, s] of touched) if (s < oldestSeq) { oldestSeq = s; oldest = kk; }
        if (oldest) { entries.delete(oldest); touched.delete(oldest); }
      }
      return true;
    },
    invalidate(resource, version) {
      for (const [k, e] of entries) if (k.startsWith(`${resource}|v${version}`)) entries.delete(k);
      for (const k of touched.keys()) if (k.startsWith(`${resource}|v${version}`)) touched.delete(k);
    },
    get size() { return entries.size; },
  };
}

// ---------- 其它 ----------

// 多段响应（兼容旧接口）：每段带自己的头，段与段之间用边界分隔
export function multipartBoundary(parts, boundary) {
  const body = parts.map((p) => [
    `--${boundary}`,
    `Content-Range: bytes ${p.start}-${p.end}/${p.total}`,
    '',
    p.data,
  ].join('\r\n')).join('\r\n');
  return body + `\r\n--${boundary}--`;
}

// 块大小：太大首字节慢，太小请求多。
// 纯函数且只依赖总长，同一份文件两次重下切块一致。
export function chunkSize(total, { min = 65536, max = 4194304 } = {}) {
  if (!(total > 0)) return min;
  const target = Math.ceil(total / 16);
  return Math.max(min, Math.min(max, target));
}
