
// 压缩：算法选择、最小阈值、压缩率、流式分块
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';

const RATIO = { br: 0.2, gzip: 0.3, deflate: 0.35, none: 1 };

export function pickEncoding(accept, { sizeBytes, minBytes = 1024 } = {}) {
  if (sizeBytes < minBytes) return 'none';
  const a = String(accept ?? '').toLowerCase();
  if (a.includes('br')) return 'br';
  if (a.includes('gzip')) return 'gzip';
  if (a.includes('deflate')) return 'deflate';
  return 'none';
}

// 压缩率：不同内容类型差很多，文本压缩比高、已压缩的图片接近 1
export function ratioFor(type, encoding) {
  const base = RATIO[encoding] ?? 1;
  if (!type) return base;
  if (type.startsWith('image/') || type.startsWith('video/')) return 1;
  if (type.startsWith('text/') || type.includes('json')) return base;
  return Math.min(1, base + 0.2);
}

export function compressedSize(bytes, ratio) {
  if (bytes < 0 || ratio <= 0) return -1;
  return Math.round(bytes * ratio);
}

// 分块：流式压缩要按块产出，块太大会增加首字节延迟
export function chunkPlan(totalBytes, { chunkBytes = 16384 } = {}) {
  if (totalBytes <= 0 || chunkBytes <= 0) return [];
  const out = [];
  for (let i = 0; i < totalBytes; i += chunkBytes) out.push(Math.min(chunkBytes, totalBytes - i));
  return out;
}

// —— 事故修复：压缩实现必须负责 Content-Length ——
// 压缩率估算只用于容量预估；线上长度必须以真实压缩产物的字节数为准。
export function compressBytes(body, encoding) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const enc = String(encoding || 'identity').toLowerCase();
  if (enc === 'identity' || enc === 'none' || !enc) return buf;
  if (enc === 'gzip') return gzipSync(buf);
  if (enc === 'deflate') return deflateSync(buf);
  if (enc === 'br') return brotliCompressSync(buf);
  throw new Error(`compress: 不支持的压缩编码 "${encoding}"`);
}

// 按 Accept-Encoding 与阈值决定是否压缩，并把响应头改成与真实线上字节一致：
// 压缩时写 Content-Encoding 且 Content-Length = 压缩后长度；
// 不压缩时 Content-Length = 原始长度。返回新 headers 与最终 body，不改入参。
// 事故里 Content-Length 仍写原长（gzip 后约只剩 30%），客户端按长度读取断流、读 0 字节。
export function applyCompression(headers, body, acceptEncoding, { minBytes = 1024 } = {}) {
  const h = { ...(headers || {}) };
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const encoding = pickEncoding(acceptEncoding || '', { sizeBytes: buf.length, minBytes });
  if (encoding === 'none') {
    delete h['content-encoding'];
    h['content-length'] = String(buf.length);
    return { headers: h, body: buf, encoding: 'identity' };
  }
  const compressed = compressBytes(buf, encoding);
  h['content-encoding'] = encoding;
  h['content-length'] = String(compressed.length); // 关键：声明长度跟随压缩产物
  return { headers: h, body: compressed, encoding };
}

// 长度一致性断言：定长响应的 Content-Length 必须等于实际字节数；
// 走 chunked（Transfer-Encoding）时没有 Content-Length，返回 null 表示不适用。
// 不一致时返回 { declared, actual }，一致返回 null。
export function lengthMismatch(headers, body) {
  const h = headers || {};
  if (h['transfer-encoding'] || h['Transfer-Encoding']) return null;
  const raw = h['content-length'] ?? h['Content-Length'];
  if (raw === undefined || raw === null || raw === '') return { declared: null, actual: byteLengthOf(body) };
  const declared = Number(raw);
  const actual = byteLengthOf(body);
  if (!Number.isFinite(declared)) return { declared: String(raw), actual };
  return declared === actual ? null : { declared, actual };
}

function byteLengthOf(body) {
  if (Buffer.isBuffer(body)) return body.length;
  if (body && typeof body === 'object' && typeof body.length === 'number') return body.length;
  return Buffer.byteLength(String(body ?? ''), 'utf8');
}
