
// 压缩：算法选择、最小阈值、压缩率、流式分块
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
