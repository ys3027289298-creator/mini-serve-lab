
// 分块传输：块大小编码、结束标记、读取端拼接
export function encode(chunks) {
  const out = [];
  for (const c of chunks) {
    const size = Buffer.byteLength(c, "utf8").toString(16);
    out.push(size + "\r\n" + c + "\r\n");
  }
  out.push("0\r\n\r\n");
  return out.join("");
}

export function parse(body) {
  const chunks = [];
  let i = 0;
  const s = String(body ?? "");
  while (i < s.length) {
    const nl = s.indexOf("\r\n", i);
    if (nl < 0) break;
    const size = parseInt(s.slice(i, nl), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = nl + 2;
    chunks.push(s.slice(start, start + size));
    i = start + size + 2;
  }
  return chunks;
}

// 块大小：太小则头部开销大，太大则首字节慢
export function chunkSize(total, { min = 8192, max = 65536 } = {}) {
  if (!(total > 0)) return min;
  return Math.max(min, Math.min(max, Math.ceil(total / 8)));
}

// 结束：最后一个块必须显式写零，否则接收方会一直等
export function hasTerminator(body) {
  return /(^|\r\n)0\r\n\r\n$/.test(String(body ?? ""));
}
