// 缓存协商：校验标记按内容算、强/弱比较、304 判定、If-None-Match 解析
//
// 标记必须由内容派生，不能由最后修改时间派生：文件系统/数据库时间通常只有
// 秒级精度，同一秒内的两次修改会得到同一个标记，第二次修改永远下发不出去。
//
// 摘要算法的选择是在「碰撞概率」和「计算成本」之间做取舍，不是越强越好：
// - 对缓存校验来说碰撞只需要「不会偶然撞上」，不需要抗伪造，因此非加密哈希
//   或截断的加密哈希都够用；
// - 摘要长度按生日界计算：n 个不同表示，碰撞概率约为 n(n-1)/2^(bits+1)。
//   1e6 个表示、目标 1e-9 只需约 69 位，128 位已远超需求，没必要上 256/512；
// - 截断 SHA-256 到 128 位后计算成本只取决于输入长度，输出更短，ETag 头更小。
import { createHash } from 'node:crypto';

const HASH_ALGORITHM = 'sha256';
// 128 位：碰撞概率在 1e9 个不同内容下仍约 3e-21，ETag 长度却只有 32 个十六进制字符
const DEFAULT_DIGEST_BYTES = 16;
const MAX_DIGEST_BYTES = 32;

// 规范化序列化：对象键排序、数组保序、undefined 归一，保证同一内容每次得到同一字符串
export function canonicalize(value) {
  if (value === undefined || value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return JSON.stringify(value);
  if (type === 'bigint') return JSON.stringify(value.toString());
  if (type === 'function' || type === 'symbol') return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (typeof value.toJSON === 'function') return canonicalize(value.toJSON());
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && typeof value[k] !== 'function')
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
}

// 内容摘要：默认 SHA-256 截断到 128 位；同一内容重算两次结果相同
export function digest(content, { bytes = DEFAULT_DIGEST_BYTES, algorithm = HASH_ALGORITHM } = {}) {
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_DIGEST_BYTES) {
    throw new RangeError(`digest bytes 必须在 1..${MAX_DIGEST_BYTES}`);
  }
  return createHash(algorithm).update(String(content), 'utf8').digest('hex').slice(0, bytes * 2);
}

// 按「不同表示数量」与目标碰撞概率选摘要长度，体现碰撞概率/成本权衡
export function digestBytesFor(distinctRepresentations, { targetCollision = 1e-9 } = {}) {
  const n = Number(distinctRepresentations);
  if (!(n >= 1) || !(targetCollision > 0 && targetCollision < 1)) {
    throw new RangeError('distinctRepresentations >= 1 且 targetCollision 在 (0,1)');
  }
  // n(n-1)/2^(bits+1) <= target  =>  bits >= log2(n(n-1)/(2*target))
  const neededBits = Math.ceil(Math.log2((n * (n - 1)) / (2 * targetCollision)));
  const bytes = Math.max(4, Math.ceil(Math.max(neededBits, 0) / 8));
  return Math.min(bytes, MAX_DIGEST_BYTES);
}

// 强校验：逐字节等价。字符串按原样哈希；对象先规范化，避免键顺序造成假变更
export function strongEtag(body, { bytes = DEFAULT_DIGEST_BYTES } = {}) {
  const s = typeof body === 'string' ? body : canonicalize(body);
  return `"${digest(s, { bytes })}"`;
}

// 内容摘要标记的别名，强调标记 = 内容哈希，与时间无关
export const contentEtag = strongEtag;

// 响应表示的标记：默认覆盖整个表示。列表接口不能只哈希 items，
// total、next、分页参数等元数据变化同样会影响展示，必须一起纳入摘要
export function representationEtag(representation, { fields, omit = [], bytes = DEFAULT_DIGEST_BYTES } = {}) {
  let value = representation;
  if (fields && Array.isArray(fields) && typeof representation === 'object' && representation !== null) {
    const picked = {};
    for (const key of fields) if (key in representation) picked[key] = representation[key];
    value = picked;
  }
  if (omit.length && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const copy = {};
    for (const key of Object.keys(value)) if (!omit.includes(key)) copy[key] = value[key];
    value = copy;
  }
  return strongEtag(value, { bytes });
}

// 列表标记：items 与 total/next/offset/limit/cursor 等元数据一起算
// listEtag(items, { total: 3, next: 10 }) 才会在新增时改变标记
export function listEtag(items, meta = {}, { bytes = DEFAULT_DIGEST_BYTES } = {}) {
  return representationEtag({ items, ...meta }, { bytes });
}

export const pageEtag = listEtag;

// 弱校验标记：先做语义规范化再去哈希（JSON 空白/键序不影响，文本折叠空白）
// 弱比较宽松，可能把「细节不同但语义相同」当成未修改，因此不适合承载
// 必须精确下发的字段（例如分页总数）
export function normalizeForWeak(body) {
  if (typeof body !== 'string') return canonicalize(body);
  const text = body.trim();
  try {
    return canonicalize(JSON.parse(text));
  } catch {
    return text.replace(/\s+/g, ' ');
  }
}

export function weakContentEtag(body, { bytes = DEFAULT_DIGEST_BYTES } = {}) {
  return 'W/"' + digest(normalizeForWeak(body), { bytes }) + '"';
}

// 给已有标记加弱前缀
export function weakEtag(etag) {
  return String(etag).startsWith('W/') ? etag : 'W/' + etag;
}

export function isWeak(etag) {
  return String(etag).startsWith('W/');
}

const stripWeak = (tag) => String(tag).trim().replace(/^W\//, '');

// 强比较：双方都必须是强标记且完全一致
export function strongMatch(a, b) {
  if (!a || !b || isWeak(a) || isWeak(b)) return false;
  return String(a).trim() === String(b).trim();
}

// 弱比较：忽略 W/ 前缀后比较，语义等价的标记可以命中
export function weakMatch(a, b) {
  if (!a || !b) return false;
  return stripWeak(a) === stripWeak(b);
}

// 304 判定：If-None-Match 按 HTTP 语义使用弱比较（即使当前是强标记）
export function notModified(ifNoneMatch, current, { strong = false } = {}) {
  if (!ifNoneMatch || !current) return false;
  const tags = String(ifNoneMatch).split(',').map((s) => s.trim());
  if (tags.includes('*')) return true;
  return tags.some((t) => (strong ? strongMatch(t, current) : weakMatch(t, current)));
}

// If-Match：写操作要防止覆盖别人的修改，不匹配返回 412
// HTTP 规定 If-Match 使用强比较，弱标记不能满足
export function preconditionFailed(ifMatch, current) {
  if (!ifMatch) return false;
  if (String(ifMatch).trim() === '*') return false;
  const tags = String(ifMatch).split(',').map((s) => s.trim());
  if (!current) return true;
  return !tags.some((t) => strongMatch(t, current));
}
