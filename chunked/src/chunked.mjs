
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

// —— Buffer 级分帧：长度按真实字节算，gzip 二进制与多字节中文都安全 ——
// 压缩后又决定不声明 Content-Length 时，走 Transfer-Encoding: chunked 用这套帧。
export function encodeBuffer(chunks) {
  const list = Array.isArray(chunks) ? chunks : [chunks];
  const parts = [];
  for (const c of list) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c ?? ""), "utf8");
    parts.push(Buffer.from(`${buf.length.toString(16)}\r\n`, "ascii"));
    parts.push(buf);
    parts.push(Buffer.from("\r\n", "ascii"));
  }
  parts.push(Buffer.from("0\r\n\r\n", "ascii"));
  return Buffer.concat(parts);
}

// 解码 Buffer 分帧，拼回原始字节（二进制安全）
export function decodeBuffer(wire) {
  const buf = Buffer.isBuffer(wire) ? wire : Buffer.from(String(wire ?? ""), "binary");
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(0x0a, i); // \n
    if (nl < 0) break;
    const size = parseInt(buf.subarray(i, nl).toString("ascii").trim(), 16);
    if (!Number.isFinite(size) || size === 0) break; // 结束块
    const start = nl + 1;
    out.push(buf.subarray(start, start + size));
    i = start + size + 2; // 跳过块体后的 \r\n
  }
  return Buffer.concat(out);
}
