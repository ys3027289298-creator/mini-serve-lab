
import zlib from 'node:zlib';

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

// ---- 按内容类型跳过 ----
// 判断依据是响应头的 Content-Type，而不是文件扩展名。
// 这些类型本身已经是压缩/高熵编码，再压一次只会加上头部和字典，体积不降反升。
const INCOMPRESSIBLE_TYPES = [
  'image/', 'video/', 'audio/',
  'application/zip', 'application/gzip', 'application/x-gzip',
  'application/x-rar-compressed', 'application/x-7z-compressed',
  'application/x-bzip2', 'application/x-xz',
  'application/pdf',
  'application/vnd.android.package-archive', // apk
  'application/x-www-form-urlencoded',
];
// 已经带过内容编码的，绝不能二次编码
const INCOMPRESSIBLE_SUBTYPES = ['+zip', '+gzip', '+compressed'];

function parseType(type) {
  if (!type) return '';
  // 去掉 ; charset=... 等参数，再统一小写
  return String(type).split(';')[0].trim().toLowerCase();
}

export function shouldCompressType(type) {
  const t = parseType(type);
  if (!t) return true; // 无类型信息不武断跳过，交给实测压缩比兜底
  if (t === 'image/svg+xml') return true; // SVG 是文本，照常可压
  if (INCOMPRESSIBLE_TYPES.some((p) => t.startsWith(p))) return false;
  if (INCOMPRESSIBLE_SUBTYPES.some((s) => t.endsWith(s))) return false;
  return true;
}

// ---- 内容协商：按客户端声明的能力（Accept-Encoding，含 q 值）选算法 ----
const SUPPORTED_ENCODINGS = ['br', 'gzip', 'deflate'];

export function parseAcceptEncoding(accept) {
  const out = [];
  for (const part of String(accept ?? '').split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';').map((s) => s.trim());
    if (!token) continue;
    let q = 1;
    for (const p of params) {
      const m = p.match(/^q\s*=\s*([0-9]*\.?[0-9]+)$/);
      if (m) q = Number(m[1]);
    }
    out.push({ encoding: token, q });
  }
  return out;
}

export function negotiateEncoding(accept) {
  const accepted = parseAcceptEncoding(accept).filter((x) => x.q > 0);
  let best = 'identity';
  let bestQ = 0;
  for (const { encoding, q } of accepted) {
    if (encoding === 'identity') {
      if (q > bestQ) { best = 'identity'; bestQ = q; }
      continue;
    }
    if (!SUPPORTED_ENCODINGS.includes(encoding)) continue;
    // q 相同则保留客户端的声明顺序（RFC 7231），故只在严格更大时替换
    if (q > bestQ) { best = encoding; bestQ = q; }
  }
  return best;
}

// ---- 确定性压缩：同一份响应压两次必须得到同样的字节 ----
// gzip 头默认带 mtime，显式置 0；brotli 本身不含时间戳。
function encodeBuffer(body, encoding, level) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  if (encoding === 'gzip') {
    return zlib.gzipSync(buf, { mtime: 0, level: level ?? zlib.constants.Z_DEFAULT_COMPRESSION });
  }
  if (encoding === 'deflate') {
    return zlib.deflateSync(buf, { level: level ?? zlib.constants.Z_DEFAULT_COMPRESSION });
  }
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buf, level != null
      ? { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: level } }
      : {});
  }
  return buf;
}

// 实测压缩比 = 压缩后体积 / 原始体积（题面公式：压缩后体积 = 原始体积 × 压缩比）
export function actualRatio(originalBytes, compressedBytes) {
  if (originalBytes <= 0) return 1;
  return compressedBytes / originalBytes;
}

// 主入口：类型跳过 + 小响应跳过 + 实测压缩比 > 1 回退为不压。
// 即使 Content-Type 看起来可压（例如 JSON 里嵌了 base64 图片），
// 只要实测没收益就回退，调用方拿到的头部与字节始终自洽。
export function compressResponse(body, {
  type,
  accept = 'gzip',
  minBytes = 1024,
  level,
} = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
  if (buf.length < minBytes || !shouldCompressType(type)) {
    return { encoding: 'identity', body: buf, ratio: 1, compressed: false };
  }
  const encoding = negotiateEncoding(accept);
  if (encoding === 'identity') {
    return { encoding: 'identity', body: buf, ratio: 1, compressed: false };
  }
  const out = encodeBuffer(buf, encoding, level);
  const ratio = actualRatio(buf.length, out.length);
  if (ratio >= 1) {
    // 输入已无冗余：头部和字典让结果更大，放弃压缩
    return { encoding: 'identity', body: buf, ratio: 1, compressed: false };
  }
  return { encoding, body: out, ratio, compressed: true };
}

// ---- 长度头：压了响应体就不能继续发原始长度 ----
// 两条路只能二选一：chunked 分块传输（删掉长度头），或压完重算长度。
// 混用（新体配旧长度）会让客户端按长度读到一半就判定响应结束。
export function lengthHeadersFor(mode, compressedBytes) {
  if (mode === 'chunked') {
    return { 'transfer-encoding': 'chunked', 'content-length': null };
  }
  if (mode === 'length') {
    return { 'content-length': String(compressedBytes), 'transfer-encoding': null };
  }
  throw new Error(`unknown transfer mode: ${mode}`);
}

// 一次性产出与压缩结果自洽的响应头。Vary 让缓存按协商维度分桶。
export function headersForCompression(result, { mode = 'length' } = {}) {
  const headers = { vary: 'Accept-Encoding' };
  if (!result.compressed) {
    headers['content-length'] = String(result.body.length);
    return headers;
  }
  headers['content-encoding'] = result.encoding;
  Object.assign(headers, lengthHeadersFor(mode, result.body.length));
  return headers;
}

// ---- 缓存键：把内容协商结果作为键的一部分 ----
// 只按 URL 存会把「压过的版本」发给不支持压缩的客户端，对方解不开。
export function cacheKey(url, acceptEncoding) {
  const encoding = negotiateEncoding(acceptEncoding);
  return `${url}${url.includes('?') ? '&' : '?'}_enc=${encoding}`;
}

// 已有缓存基础设施的场景：直接把协商维度拼进任意基础键
export function variantKey(baseKey, acceptEncoding) {
  return `${baseKey}#enc=${negotiateEncoding(acceptEncoding)}`;
}

export function withVary(headers = {}) {
  const existing = headers.vary ? String(headers.vary).split(',').map((s) => s.trim()) : [];
  if (!existing.some((v) => v.toLowerCase() === 'accept-encoding')) existing.push('Accept-Encoding');
  return { ...headers, vary: existing.join(', ') };
}

// ---- 压缩级别：按内容重复度选，而不是全局拉满 ----
// 冗余度用香农熵估算：1 - 字节熵/8，文本重复多、接近 1，随机/已压缩内容接近 0。
export function redundancy(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
  if (buf.length === 0) return 0;
  const counts = new Array(256).fill(0);
  for (const b of buf) counts[b] += 1;
  let entropy = 0;
  for (const c of counts) {
    if (!c) continue;
    const p = c / buf.length;
    entropy -= p * Math.log2(p);
  }
  return Math.min(1, Math.max(0, 1 - entropy / 8));
}

// 重复度低的用低级别更划算：高级别换来的体积很小，CPU 却照付。
export function pickLevel(body, encoding = 'gzip') {
  const r = redundancy(body);
  let gzip;
  if (r < 0.15) gzip = 1;
  else if (r < 0.4) gzip = 6;
  else gzip = 9;
  if (encoding === 'br') {
    // brotli 质量档 0..11，与 gzip 1/6/9 对齐到同档语义
    const br = gzip === 1 ? 4 : gzip === 6 ? 9 : 11;
    return { level: br, redundancy: r };
  }
  if (encoding === 'deflate') return { level: gzip, redundancy: r };
  return { level: gzip, redundancy: r };
}

// ---- 压缩位置：应用内 vs 前置代理，按 CPU 占用与可定制程度排序选 ----
// 应用内：看得见业务语义、能按内容类型/业务定制，但占应用自身 CPU；
// 代理：省应用 CPU、集中管理，却看不到业务语义、无法按业务定制。
export function chooseCompressionPlacement({
  cpuCostApp = 3,
  cpuCostProxy = 1,
  customizationApp = 3,
  customizationProxy = 1,
  weights = { cpu: 1, customization: 1 },
} = {}) {
  const scoreApp = weights.cpu * cpuCostApp - weights.customization * customizationApp;
  const scoreProxy = weights.cpu * cpuCostProxy - weights.customization * customizationProxy;
  // 分数越低越优（成本为正、能力为负）
  return {
    app: { score: scoreApp, cpuCost: cpuCostApp, customization: customizationApp },
    proxy: { score: scoreProxy, cpuCost: cpuCostProxy, customization: customizationProxy },
    choice: scoreApp <= scoreProxy ? 'app' : 'proxy',
  };
}
