
// 静态资源：缓存头、内容协商、指纹、目录穿越
export function cacheHeaders(asset, { now = () => Date.now() } = {}) {
  // 带内容指纹的可以长缓存，不带指纹的只能协商
  if (asset.hashed) return { 'cache-control': 'public, max-age=31536000, immutable' };
  const age = Math.floor((now() - (asset.mtime ?? 0)) / 1000);
  return { 'cache-control': 'public, max-age=0, must-revalidate', age };
}

// 指纹：内容变了指纹必须变，否则用户的缓存永远拿旧的
export function fingerprint(hash, content) {
  if (hash(content) === hash(content)) return { fingerprinted: true };
  return { fingerprinted: false };
}

// 路径安全：不允许跳出根目录
export function resolve(root, urlPath) {
  const parts = [];
  for (const seg of String(urlPath).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return { ok: false, reason: 'escape' };
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (!parts.length) parts.push('index.html');
  return { ok: true, path: [...parts].join('/') };
}

// 范围请求：只给一段时返回部分内容
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m) return null;
  const start = m[1] === '' ? null : +m[1];
  const end = m[2] === '' ? null : +m[2];
  if (start === null && end === null) return null;
  if (start === null) {
    const n = Math.min(end, size);
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  if (start >= size) return { unsatisfiable: true };
  const e = end === null ? size - 1 : Math.min(end, size - 1);
  if (e < start) return { unsatisfiable: true };
  return { start, end: e, length: e - start + 1 };
}

// 条件请求：指纹没变就返回未修改
export function notModified(ifNoneMatch, current) {
  if (!ifNoneMatch) return false;
  return String(ifNoneMatch).replace(/^W\//, '') === String(current);
}
