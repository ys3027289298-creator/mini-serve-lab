
// 缓存协商：强/弱校验、304 判定、If-None-Match 解析
export function strongEtag(body) {
  let h1 = 0x811c9dc5, h2 = 0x1000193;
  const s = String(body ?? '');
  for (let i = 0; i < s.length; i++) {
    h1 ^= s.charCodeAt(i); h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = (h2 + s.charCodeAt(i) * (i + 1)) >>> 0;
  }
  return `"${h1.toString(16)}${h2.toString(16)}"`;
}

// 弱校验：内容语义相同就算命中，比如只差空白
export function weakEtag(etag) {
  return String(etag).startsWith('W/') ? etag : 'W/' + etag;
}

export function isWeak(etag) {
  return String(etag).startsWith('W/');
}

// 304 判定：客户端带来的 etag 与当前一致就不传 body
export function notModified(ifNoneMatch, current) {
  if (!ifNoneMatch || !current) return false;
  const tags = String(ifNoneMatch).split(',').map((s) => s.trim());
  if (tags.includes('*')) return true;
  const strip = (e) => String(e).replace(/^W\//, '');
  return tags.some((t) => strip(t) === strip(current));
}

// If-Match：写操作要防止覆盖别人的修改，不匹配返回 412
export function preconditionFailed(ifMatch, current) {
  if (!ifMatch) return false;
  if (String(ifMatch).trim() === '*') return false;
  const tags = String(ifMatch).split(',').map((s) => s.trim().replace(/^W\//, ''));
  return !tags.includes(String(current).replace(/^W\//, ''));
}
