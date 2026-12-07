
// 统一出口（egress）：所有响应经过这一层完成
//   协商(Accept) -> 序列化 -> Content-Type 跟随实际方式 -> 字符集统一 utf-8
//   -> 压缩并改写 Content-Length（或走 chunked）-> 出口断言
//
// 对应事故的四条结论：
//  1. 声明的类型必须和序列化方式一致：JSON 用 application/json，纯文本用 text/plain；
//  2. Accept 协商要真正生效，满足不了就 415 + Allow，不悄悄回退 200；
//  3. 字符集在出口唯一统一为 utf-8（历史 GBK 数据先在 charset 模块转码）；
//  4. gzip 压缩后必须把 Content-Length 改成压缩后实际长度，或干脆走 chunked。
import { choose } from '../../negotiate/src/negotiate.mjs';
import { typeForFormat, withCharset, baseType, isJsonContentType } from '../../contenttype/src/contenttype.mjs';
import { applyCompression, lengthMismatch } from '../../compress/src/compress.mjs';
import { encodeBuffer, decodeBuffer } from '../../chunked/src/chunked.mjs';
import { merge as mergeVary } from '../../vary/src/vary.mjs';
import { UNIFIED_CHARSET, isValidUtf8 } from '../../charset/src/charset.mjs';
import { gunzipSync, brotliDecompressSync, inflateSync } from 'node:zlib';

export const JSON_TYPE = 'application/json';
export const TEXT_TYPE = 'text/plain';
export const SUPPORTED_TYPES = [JSON_TYPE, TEXT_TYPE];
// 本实验按事故约定：Accept 无法满足时返回 415 并带 Allow（严格协商）。
// （HTTP 语义里 Accept 不匹配更常见的是 406；这里以任务约定的 415 为准。）
export const STATUS_UNSUPPORTED_MEDIA_TYPE = 415;

export class EgressAssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EgressAssertionError';
  }
}

function lowerHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

// 协商闸门：Accept 能匹配 offered 中任一类型就放行。
// 无头/空头按既有约定取第一个可产出类型（默认 JSON）。
export function negotiateAccept(accept, offered = SUPPORTED_TYPES) {
  const list = Array.isArray(offered) && offered.length ? offered : SUPPORTED_TYPES;
  const choice = choose(accept == null ? '' : String(accept), list);
  if (choice.type) {
    return { ok: true, type: choice.type, exact: choice.exact ?? true, q: choice.q ?? 1 };
  }
  return {
    ok: false,
    status: STATUS_UNSUPPORTED_MEDIA_TYPE,
    headers: { allow: list.join(', '), vary: 'accept' },
  };
}

// 出口一致性断言：响应头声明的类型必须和真实字节对得上。
// application/json 的体必须真能被 JSON 解析（事故里第一个字符就抛）；
// text/plain 的体必须是合法 UTF-8（字符集统一的兜底）。
export function assertContentTypeConsistent(body, contentType) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const type = baseType(contentType);
  if (type === JSON_TYPE) {
    try {
      JSON.parse(buf.toString('utf8'));
    } catch (err) {
      const first = buf.length ? `0x${buf[0].toString(16).padStart(2, '0')}` : '空体';
      throw new EgressAssertionError(
        `声明 Content-Type=${contentType} 但响应体不是合法 JSON（首字节 ${first}）：${err.message}`,
      );
    }
    return true;
  }
  if (type === TEXT_TYPE && !isValidUtf8(buf)) {
    throw new EgressAssertionError('text/plain 响应体不是合法 UTF-8：字符集必须在出口统一为 utf-8');
  }
  return true;
}

// 线帧收尾：压缩（含 Content-Length 改写）或 chunked 分帧。
// 输入 payload 是序列化后的原始字节；返回最终线上 body 与头。
export function finalizeResponse({
  status = 200,
  payload,
  mediaType = TEXT_TYPE,
  headers = {},
  acceptEncoding = '',
  compress = true,
  minCompressBytes = 1024,
  chunked = false,
  charset = UNIFIED_CHARSET,
}) {
  const h = { ...lowerHeaders(headers) };
  if (!h['content-type']) h['content-type'] = withCharset(mediaType, charset);

  let body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  let encoding = 'identity';

  if (compress) {
    const r = applyCompression(h, body, acceptEncoding, { minBytes: minCompressBytes });
    Object.assign(h, r.headers);
    body = r.body;
    encoding = r.encoding;
    if (encoding !== 'identity') h.vary = mergeVary(h.vary || '', 'Accept-Encoding');
  }

  if (chunked) {
    // 不声明长度，改走分块：接收方按块读，不会被错误的 Content-Length 截断
    delete h['content-length'];
    h['transfer-encoding'] = 'chunked';
    body = encodeBuffer([body]);
  } else {
    // 定长：长度必须等于最终（可能已压缩）字节数 —— 压缩层已设置，这里兜底校正
    h['content-length'] = String(body.length);
  }

  return { status, headers: h, body, payload, encoding, mediaType: baseType(h['content-type']) };
}

function unsupportedResponse({ acceptStr, offered, charset, extraHeaders }) {
  const payload = Buffer.from(JSON.stringify({
    error: 'unsupported_media_type',
    message: `Accept "${acceptStr}" 无法满足；服务可产出：${offered.join(', ')}`,
    allow: offered,
  }), 'utf8');
  const headers = {
    'content-type': withCharset(JSON_TYPE, charset),
    allow: offered.join(', '),
    vary: 'accept',
    ...lowerHeaders(extraHeaders),
  };
  const res = finalizeResponse({
    status: STATUS_UNSUPPORTED_MEDIA_TYPE,
    payload,
    mediaType: JSON_TYPE,
    headers,
    compress: false,
    chunked: false,
  });
  return { ...res, negotiated: { ok: false, status: STATUS_UNSUPPORTED_MEDIA_TYPE, headers: { allow: headers.allow, vary: 'accept' } } };
}

// 统一出口主入口。三种给内容的方式：
//   json: 对象            -> JSON 序列化，application/json
//   text: 字符串          -> 纯文本序列化，text/plain（出错分支也走这里，类型不再照抄默认值）
//   body + contentType    -> 调用方已序列化的字节，类型必须与内容一致（会过断言）
//   representations       -> 协商驱动：{ 'application/json': 值, 'text/plain': 字符串 }，
//                             出口按 Accept 选中的类型渲染
// 其余选项：accept / acceptEncoding / offered / charset / compress / minCompressBytes /
//          chunked / headers(追加或覆盖) / enforceAccept / assertConsistency
export function buildResponse(input = {}) {
  const {
    status = 200,
    accept = '',
    acceptEncoding = '',
    json,
    text,
    body: givenBody,
    contentType: givenType,
    representations,
    offered: offeredRaw,
    charset = UNIFIED_CHARSET,
    compress = true,
    minCompressBytes = 1024,
    chunked = false,
    headers: extraHeaders = {},
    enforceAccept = true,
    assertConsistencyOn = true,
  } = input;

  const acceptStr = String(accept ?? '').trim();
  const offered = offeredRaw ?? (representations ? Object.keys(representations) : SUPPORTED_TYPES);
  const neg = negotiateAccept(acceptStr, offered);

  // 协商不通过：415 + Allow，而不是悄悄回退默认 200
  if (enforceAccept && acceptStr && !neg.ok) {
    return unsupportedResponse({ acceptStr, offered, charset, extraHeaders });
  }

  const headers = {};
  if (acceptStr) headers.vary = 'accept';

  let payload;
  let mediaType;

  if (representations) {
    // 协商真正决定序列化方式
    const key = neg.ok ? neg.type : SUPPORTED_TYPES[0];
    const renderer = representations[key] ?? representations[baseType(key)];
    if (renderer === undefined) {
      return unsupportedResponse({ acceptStr: acceptStr || '*/*', offered, charset, extraHeaders });
    }
    const rendered = typeof renderer === 'function' ? renderer() : renderer;
    if (rendered && typeof rendered === 'object' && !Buffer.isBuffer(rendered) && 'body' in rendered) {
      payload = Buffer.isBuffer(rendered.body) ? rendered.body : Buffer.from(String(rendered.body), 'utf8');
      mediaType = baseType(rendered.contentType || key);
    } else if (baseType(key) === JSON_TYPE || (rendered && typeof rendered === 'object')) {
      payload = Buffer.from(JSON.stringify(rendered), 'utf8');
      mediaType = JSON_TYPE;
    } else {
      payload = Buffer.from(String(rendered), 'utf8');
      mediaType = TEXT_TYPE;
    }
  } else if (givenBody !== undefined) {
    payload = Buffer.isBuffer(givenBody) ? givenBody : Buffer.from(String(givenBody), 'utf8');
    mediaType = typeForFormat(givenType || JSON_TYPE);
  } else if (json !== undefined) {
    payload = Buffer.from(JSON.stringify(json), 'utf8');
    mediaType = JSON_TYPE;
  } else if (text !== undefined) {
    payload = Buffer.from(String(text), 'utf8');
    mediaType = TEXT_TYPE;
  } else {
    payload = Buffer.alloc(0);
    mediaType = TEXT_TYPE;
  }

  // 字符集在出口唯一设置；类型由序列化方式决定
  headers['content-type'] = withCharset(mediaType, charset);

  if (assertConsistencyOn) {
    assertContentTypeConsistent(payload, headers['content-type']);
  }

  // 网关/调用方追加的头（同名小写覆盖；真实链路里网关可能改写头）
  Object.assign(headers, lowerHeaders(extraHeaders));

  const res = finalizeResponse({
    status,
    payload,
    mediaType,
    headers,
    acceptEncoding,
    compress,
    minCompressBytes,
    chunked,
    charset,
  });
  return { ...res, negotiated: neg };
}

// 接收端解码：先去 chunked 帧，再按 Content-Encoding 解压，得到序列化原始字节。
// 模拟安卓/iOS 客户端拿到响应后的完整读取链路。
export function decodeResponse(res) {
  let body = Buffer.isBuffer(res?.body) ? res.body : Buffer.from(res?.body ?? []);
  const h = res?.headers || {};
  if (h['transfer-encoding'] === 'chunked') body = decodeBuffer(body);
  const enc = String(h['content-encoding'] || 'identity').toLowerCase();
  if (enc === 'gzip') body = gunzipSync(body);
  else if (enc === 'br') body = brotliDecompressSync(body);
  else if (enc === 'deflate') body = inflateSync(body);
  return body;
}

// 出口全量断言：把四条不变量一次查完，返回 { ok, errors }
export function verifyEgress(res) {
  const errors = [];
  const h = res?.headers || {};
  const ct = h['content-type'];
  if (!ct) {
    errors.push('缺少 Content-Type');
  } else {
    const type = baseType(ct);
    if ((type === JSON_TYPE || type === TEXT_TYPE) && !/charset=utf-8\b/i.test(ct)) {
      errors.push(`文本/JSON 响应必须在出口声明 charset=utf-8：${ct}`);
    }
    try {
      assertContentTypeConsistent(res.payload ?? res.body, ct);
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (h['transfer-encoding'] === 'chunked') {
    if (h['content-length'] !== undefined) errors.push('chunked 响应不应同时声明 Content-Length');
    try {
      const decoded = decodeBuffer(res.body);
      if (!Buffer.isBuffer(decoded)) throw new Error('分帧解码失败');
    } catch (err) {
      errors.push(`chunked 帧无法解析：${err.message}`);
    }
  } else {
    const mismatch = lengthMismatch(h, res.body);
    if (mismatch) errors.push(`Content-Length 与实际字节不符：声明 ${mismatch.declared}，实际 ${mismatch.actual}`);
  }
  if (h['content-encoding'] && h['content-encoding'] !== 'identity' && h['transfer-encoding'] !== 'chunked') {
    // 定长压缩响应：长度已在上面核对；再看压缩魔数（gzip）
    if (h['content-encoding'] === 'gzip' && Buffer.isBuffer(res.body) && !(res.body[0] === 0x1f && res.body[1] === 0x8b)) {
      errors.push('声明 Content-Encoding: gzip 但体不是 gzip 魔数');
    }
  }
  return { ok: errors.length === 0, errors };
}

// 断言版：不满足就抛 EgressAssertionError（出口层统一加的断言入口）
export function assertEgress(res) {
  const { ok, errors } = verifyEgress(res);
  if (!ok) throw new EgressAssertionError(`出口断言失败：\n - ${errors.join('\n - ')}`);
  return res;
}

// 出口层「200 + JSON」断言：JSON 接口的成功响应必须是 200、类型为 application/json，
// 且体真的能解析成 JSON。事故后在出口统一加上的那道守卫。
export function assertJsonSuccess(res) {
  if (!res || res.status !== 200) {
    throw new EgressAssertionError(`JSON 成功响应应为状态 200，实际 ${res?.status}`);
  }
  const ct = res.headers?.['content-type'] || '';
  if (!isJsonContentType(ct)) {
    throw new EgressAssertionError(`JSON 接口响应的 Content-Type 应为 application/json，实际 ${ct}`);
  }
  assertContentTypeConsistent(res.payload ?? res.body, ct);
  return res;
}

// 供调用方按格式名取类型（与 contenttype.typeForFormat 同义，出口再包一层）
export { typeForFormat };
