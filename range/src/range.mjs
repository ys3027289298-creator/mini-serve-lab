
// 分段下载：断点续传、多段合并、区间重叠
export function plan(ranges, size) {
  const fixed = [];
  for (const r of ranges) {
    const a = Math.max(0, Math.min(r.start, size - 1));
    const b = Math.max(a, Math.min(r.end, size - 1));
    fixed.push({ start: a, end: b });
  }
  // 按起点排序并合并重叠或相接的区间，否则会重复传输
  fixed.sort((x, y) => x.start - y.start);
  const merged = [];
  for (const r of fixed) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

// 续传：客户端带来已下载的字节数，从那里继续
export function resumeOffset(rangeHeader, size) {
  const m = /^bytes=(\d+)-$/.exec(String(rangeHeader ?? '').trim());
  if (!m) return { offset: 0, full: true };
  const off = +m[1];
  if (off >= size) return { offset: 0, full: true, reason: 'beyond_end' };
  return { offset: off, full: false };
}

// 多段响应：每段带自己的头，段与段之间用边界分隔
export function multipartBoundary(parts, boundary) {
  const body = parts.map((p) => [
    `--${boundary}`,
    `Content-Range: bytes ${p.start}-${p.end}/${p.total}`,
    '',
    p.data,
  ].join('\r\n')).join('\r\n');
  return body + `\r\n--${boundary}--`;
}

// 块大小：太大首字节慢，太小请求多
export function chunkSize(total, { min = 65536, max = 4194304 } = {}) {
  if (!(total > 0)) return min;
  const target = Math.ceil(total / 16);
  return Math.max(min, Math.min(max, target));
}
