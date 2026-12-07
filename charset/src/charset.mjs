
// 字符集：出口统一 utf-8；数据库里历史 GBK 数据在读入时先转成 JS 字符串。
// 事故里某段老代码直接把 GBK 本地字节写出去，响应头却声明 charset=utf-8，
// 中文在客户端全部乱码。正确链路是：GBK 字节 -> 解码成字符串 -> 出口按 utf-8 编码。
export const UNIFIED_CHARSET = 'utf-8';
export const LEGACY_ENCODING = 'gbk';

const decoders = new Map();

function getDecoder(encoding) {
  const key = String(encoding || UNIFIED_CHARSET).toLowerCase();
  if (!decoders.has(key)) decoders.set(key, new TextDecoder(key));
  return decoders.get(key);
}

// 把历史字段的本地编码字节解码成 JS 字符串。
// 入参支持 Buffer/Uint8Array；也支持数据库驱动按 latin1/binary 取回的字符串
// （每个字符的码元就是一个原始字节，码元全部 <= 0xFF）。
// 若字符串里已有码元 > 0xFF（正常的中文 JS 字符串），说明它早已解码，原样返回。
export function decodeLegacy(value, encoding = LEGACY_ENCODING) {
  if (value === null || value === undefined) return '';
  let bytes;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    bytes = value;
  } else if (typeof value === 'string') {
    if ([...value].some((ch) => ch.charCodeAt(0) > 0xff)) return value;
    bytes = Buffer.from(value, 'latin1');
  } else {
    bytes = Buffer.from(String(value), 'utf8');
  }
  return getDecoder(encoding).decode(bytes);
}

// GBK 是这批历史数据的实际存储编码，给一个语义化别名
export function decodeGbk(value) {
  return decodeLegacy(value, LEGACY_ENCODING);
}

// 出口编码：所有文本最终都写成 utf-8 字节
export function encodeUtf8(text) {
  return Buffer.from(String(text ?? ''), 'utf8');
}

// 校验字节是不是合法 utf-8（出口断言用；fatal 模式遇到非法序列就抛）
export function isValidUtf8(bytes) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    decoder.decode(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []));
    return true;
  } catch {
    return false;
  }
}

// 转换一行历史记录里的指定字段：GBK 字节 -> 正常字符串，其余字段原样保留。
// 不修改入参行，返回新行。
export function convertLegacyRow(row, fields, encoding = LEGACY_ENCODING) {
  const out = { ...(row || {}) };
  for (const field of fields || []) {
    if (out[field] !== null && out[field] !== undefined) {
      out[field] = decodeLegacy(out[field], encoding);
    }
  }
  return out;
}

// 批量转换历史表（三万多行也走同一个入口，避免各段老代码各自解码）。
// 返回 { rows, convertedFields }：convertedFields 是实际转换的字段值个数。
export function convertLegacyRows(rows, fields, encoding = LEGACY_ENCODING) {
  const list = Array.isArray(rows) ? rows : [];
  const fieldList = fields || [];
  let convertedFields = 0;
  const out = list.map((row) => {
    const next = { ...(row || {}) };
    for (const field of fieldList) {
      if (next[field] !== null && next[field] !== undefined) {
        next[field] = decodeLegacy(next[field], encoding);
        convertedFields += 1;
      }
    }
    return next;
  });
  return { rows: out, convertedFields };
}

// 从 Content-Type 头里取 charset 参数（小写），没有就返回 null
export function declaredCharset(contentType) {
  const m = /;\s*charset\s*=\s*([^\s;]+)/i.exec(String(contentType ?? ''));
  return m ? m[1].toLowerCase().replace(/^["']|["']$/g, '') : null;
}
