
// 多部分表单：边界解析（引号/裸值兼容）、请求头大小写无关查找、
// 段切分与数量上限、字段与文件分离、大小限制。
//
// 事故背景：上传接口偶发「解析不到边界」。两个根因——
// 1) Content-Type 里的 boundary 带双引号（boundary="x"），旧正则只认裸值，
//    取到空边界后 split 不出任何段；真正的边界是「去掉外层引号之后的值」，
//    请求体分隔符是 "--" + 这个真实值（引号只存在于头参数写法里）。
// 2) 请求头名按 RFC 7230 大小写不敏感，中间代理把 content-type 改写成
//    Content-Type，代码按下标小写取头直接取到 undefined。
// 另外要对部分数量设上限，防止畸形/海量分段把解析拖垮。

// 单次请求允许的最大部分数（安全兜底；调用方可按业务调小/调大）。
export const DEFAULT_MAX_PARTS = 100;
// 与 checkLimits 的教学默认值保持一致：单文件 1024B、文件总量 4096B。
export const DEFAULT_MAX_FILE = 1024;
export const DEFAULT_MAX_TOTAL = 4096;

const HEADER_SEPARATOR_CRLF = /\r\n\r\n/;

// 从 Content-Type 头值中取出 boundary 参数的真实值。
// 兼容两种写法：
//   multipart/form-data; boundary=abc
//   multipart/form-data; boundary="a b"
// 规则：带引号时去掉包裹的双引号并还原 quoted-pair 转义（\" -> "、\\ -> \）；
// 不带引号时取到分号/行尾并去掉首尾空白。参数名 boundary 本身大小写不敏感。
// 参数不存在返回 null；参数存在但值为空（boundary= 或 boundary=""）返回 ''，
// 调用方用 !boundary 统一按「没有可用边界」处理。
export function boundaryOf(contentType) {
  if (typeof contentType !== 'string' || contentType.length === 0) return null;
  const text = contentType;
  // boundary 前面必须是行首或分号（允许空白），避免匹配到 x-boundary 之类参数名。
  const nameRe = /(?:^|;)[ \t]*boundary[ \t]*=/i;
  const hit = nameRe.exec(text);
  if (!hit) return null;

  let i = hit.index + hit[0].length;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1; // 跳过 OWS

  if (text[i] === '"') {
    // quoted-string：读到未被转义的闭合引号，逐字符还原 quoted-pair。
    let j = i + 1;
    let value = '';
    let closed = false;
    while (j < text.length) {
      const ch = text[j];
      if (ch === '\\' && j + 1 < text.length) {
        value += text[j + 1];
        j += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        j += 1;
        break;
      }
      value += ch;
      j += 1;
    }
    if (closed) return value;
    // 引号未闭合（不可控输入）：宽松兜底，取到分号/行尾并按去引号处理。
    return stripWrappingQuotes(text.slice(i + 1).split(';')[0].trim());
  }

  // 裸 token / 普通值：读到下一个分号为止。
  let j = i;
  while (j < text.length && text[j] !== ';') j += 1;
  return stripWrappingQuotes(text.slice(i, j).trim());
}

// 去掉值外层的一对双引号并还原转义；不是引号包裹的原样返回。
function stripWrappingQuotes(value) {
  const s = String(value ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return s;
}

// 按 RFC 7230，请求头名大小写不敏感。绝不允许 headers['content-type'] 这种
// 直接下标访问——代理/框架可能给出 Content-Type、CONTENT-TYPE 等任意大小写。
// 支持：普通对象（任意键大小写）、WHATWG/Node Headers（带 get）、
// Map、以及 [name, value] 二元组数组（如原始头列表）。
// 找不到返回 null。
export function getHeader(headers, name) {
  if (headers == null) return null;
  const wanted = String(name).toLowerCase();

  // Headers 实例的 get() 本身就是大小写不敏感的。
  if (typeof headers.get === 'function' && typeof headers.entries === 'function') {
    try {
      const v = headers.get(name);
      if (v != null && v !== '') return v;
    } catch {
      // 落到下面的通用遍历
    }
  }

  if (headers instanceof Map) {
    for (const [key, value] of headers) {
      if (String(key).toLowerCase() === wanted) return value ?? null;
    }
    return null;
  }

  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted) {
        return pair[1] ?? null;
      }
    }
    return null;
  }

  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted) return value ?? null;
    }
  }
  return null;
}

// 取 Content-Type 头值（大小写无关）。
export function contentTypeOf(headers) {
  return getHeader(headers, 'content-type');
}

// 从请求头直接得到可用边界（头名大小写无关 + 引号兼容一步到位）。
export function boundaryFromHeaders(headers) {
  return boundaryOf(contentTypeOf(headers));
}

// 部分数量超限时抛出的类型化错误；高层入口会把它转成结构化结果。
export class MultipartLimitError extends Error {
  constructor(message, { code = 'TOO_MANY_PARTS', count = 0, maxParts = DEFAULT_MAX_PARTS } = {}) {
    super(message);
    this.name = 'MultipartLimitError';
    this.code = code;
    this.count = count;
    this.maxParts = maxParts;
  }
}

function toText(body) {
  if (typeof body === 'string') return body;
  if (body == null) return '';
  if (typeof TextDecoder !== 'undefined' && (body instanceof Uint8Array || ArrayBuffer.isView(body))) {
    return new TextDecoder('utf-8').decode(body);
  }
  return String(body);
}

// 找到段内「头 / 空行 / 内容」分隔符，优先 CRLFCRLF，兼容 LFLF。
function findHeaderSeparator(s) {
  const crlf = HEADER_SEPARATOR_CRLF.exec(s);
  if (crlf) return { index: crlf.index, length: 4 };
  const lf = s.indexOf('\n\n');
  if (lf >= 0) return { index: lf, length: 2 };
  return null;
}

// 切分：按边界切段，段内首行是头、空行之后是内容。
// boundary 必须是「去掉引号后的真实边界」；空边界直接返回 []（与事故现象一致：
// 拿空边界切分什么都切不出来）。maxParts 为部分数量上限，超过抛 MultipartLimitError。
export function splitParts(body, boundary, { maxParts = DEFAULT_MAX_PARTS } = {}) {
  if (!boundary) return [];
  const text = toText(body);
  const delim = '--' + boundary;
  const raw = text.split(delim);
  const out = [];
  for (const seg of raw) {
    const s = seg.replace(/^\r?\n/, '');
    if (!s || s.startsWith('--')) continue; // 首段前导空段 / 结束标记 --boundary-- 残余
    const sep = findHeaderSeparator(s);
    if (!sep) continue;
    const headText = s.slice(0, sep.index);
    // 段尾的 CRLF/LF 是分隔符行的收尾，去掉恰好一个行尾，保留内容自身的结尾换行。
    const content = s.slice(sep.index + sep.length).replace(/\r?\n$/, '');
    if (out.length >= maxParts) {
      throw new MultipartLimitError(`multipart 部分数量超过上限 ${maxParts}`, {
        count: out.length + 1,
        maxParts,
      });
    }
    out.push({ head: headText, content, meta: parseHead(headText) });
  }
  return out;
}

function parseHead(head) {
  const meta = { name: null, filename: null, type: null };
  for (const line of String(head).split(/\r?\n/)) {
    const disp = /name="([^"]*)"/i.exec(line);
    if (/content-disposition/i.test(line) && disp) meta.name = disp[1];
    const fn = /filename="([^"]*)"/i.exec(line);
    if (fn) meta.filename = fn[1];
    const ct = /content-type:\s*(.+)/i.exec(line);
    if (ct) meta.type = ct[1].trim();
  }
  return meta;
}

// 把段分成普通字段与文件：只有带 filename 的段才是文件，
// 纯字段段（哪怕整个请求是 multipart）一律进 fields，绝不走进文件分支。
export function classify(parts) {
  const fields = {};
  const files = [];
  for (const p of parts) {
    if (p.meta.filename) files.push({ name: p.meta.name, filename: p.meta.filename, type: p.meta.type, size: p.content.length });
    else if (p.meta.name) fields[p.meta.name] = p.content;
  }
  return { fields, files };
}

// 限制：单个文件与总量都要卡，超了要能指出是哪一个。
export function checkLimits({ fields, files }, { maxFile = DEFAULT_MAX_FILE, maxTotal = DEFAULT_MAX_TOTAL } = {}) {
  const over = files.filter((f) => f.size > maxFile);
  const total = files.reduce((a, f) => a + f.size, 0);
  return { ok: over.length === 0 && total <= maxTotal, over: over.map((f) => f.name), total, maxFile, maxTotal };
}

function decodeFormComponent(token) {
  try {
    return decodeURIComponent(token.replace(/\+/g, ' '));
  } catch {
    return token.replace(/\+/g, ' ');
  }
}

// application/x-www-form-urlencoded 纯表单解析（反例路径：纯表单不能进文件分支）。
export function parseUrlEncoded(body) {
  const fields = {};
  for (const pair of toText(body).split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = eq < 0 ? pair : pair.slice(0, eq);
    const value = eq < 0 ? '' : pair.slice(eq + 1);
    fields[decodeFormComponent(key)] = decodeFormComponent(value);
  }
  return fields;
}

// 上传接口的主入口：给它 { headers, body }（headers 可以是任意大小写键的对象、
// Headers、Map 或头数组；body 为字符串或 Buffer/Uint8Array），它按协议先判
// Content-Type，再做边界提取与切分。返回结构全部是 JSON 可序列化的纯数据，
// 因此同一份请求重放任意次结果都逐字段相同。
//
// 失败统一返回 { ok:false, reason, ... }，reason 取值：
//   missing_content_type      没有 Content-Type 头
//   not_multipart            是其他类型（如 urlencoded/json），不走 multipart 文件切分
//   boundary_unavailable     multipart 但边界缺失/为空（事故「解析不到边界」）
//   too_many_parts           部分数量超过 maxParts
//   limits_exceeded          配置了大小限制且单文件/总量超限（此时 ok=false）
export function parseMultipartRequest(request = {}, options = {}) {
  const { headers, body } = request;
  const {
    maxParts = DEFAULT_MAX_PARTS,
    maxFile,
    maxTotal,
  } = options;

  const contentType = contentTypeOf(headers);
  if (contentType == null || contentType.trim() === '') {
    return { ok: false, reason: 'missing_content_type', kind: null, contentType: null, mediaType: null, boundary: null, partCount: 0, fields: {}, files: [], limits: null };
  }

  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (!mediaType.startsWith('multipart/')) {
    // 关键路由原则：是否走 multipart 文件解析由 Content-Type/边界决定，
    // 而不是由「请求体里有没有文件字样」决定。
    return { ok: false, reason: 'not_multipart', kind: 'other', contentType, mediaType, boundary: null, partCount: 0, fields: {}, files: [], limits: null };
  }

  const boundary = boundaryOf(contentType);
  if (!boundary) {
    return { ok: false, reason: 'boundary_unavailable', kind: 'multipart', contentType, mediaType, boundary: boundary ?? null, partCount: 0, fields: {}, files: [], limits: null };
  }

  let parts;
  try {
    parts = splitParts(body, boundary, { maxParts });
  } catch (error) {
    if (error instanceof MultipartLimitError || error?.code === 'TOO_MANY_PARTS') {
      return {
        ok: false,
        reason: 'too_many_parts',
        kind: 'multipart',
        contentType,
        mediaType,
        boundary,
        maxParts: error.maxParts ?? maxParts,
        partCount: error.count ?? 0,
        fields: {},
        files: [],
        limits: null,
      };
    }
    throw error;
  }

  const { fields, files } = classify(parts);
  const hasSizeLimits = maxFile != null || maxTotal != null;
  const limits = hasSizeLimits ? checkLimits({ fields, files }, { maxFile: maxFile ?? DEFAULT_MAX_FILE, maxTotal: maxTotal ?? DEFAULT_MAX_TOTAL }) : null;

  return {
    ok: limits ? limits.ok : true,
    reason: limits && !limits.ok ? 'limits_exceeded' : 'parsed',
    kind: 'multipart',
    contentType,
    mediaType,
    boundary,
    partCount: parts.length,
    fields,
    files,
    limits,
  };
}

// 协议感知的表单入口：multipart 走文件/字段分离；urlencoded 走纯字段；
// 其他类型明确拒绝。保证纯表单提交不会被误带进文件分支。
export function parseFormRequest(request = {}, options = {}) {
  const contentType = contentTypeOf(request?.headers);
  const mediaType = (contentType ?? '').split(';')[0].trim().toLowerCase();

  if (mediaType.startsWith('multipart/')) {
    return parseMultipartRequest(request, options);
  }
  if (mediaType === 'application/x-www-form-urlencoded') {
    return {
      ok: true,
      reason: 'parsed',
      kind: 'urlencoded',
      contentType: contentType ?? null,
      mediaType,
      boundary: null,
      partCount: 0,
      fields: parseUrlEncoded(request?.body),
      files: [],
      limits: null,
    };
  }
  return {
    ok: false,
    reason: 'unsupported_form_content_type',
    kind: null,
    contentType: contentType ?? null,
    mediaType: mediaType || null,
    boundary: null,
    partCount: 0,
    fields: {},
    files: [],
    limits: null,
  };
}
