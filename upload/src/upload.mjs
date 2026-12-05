
// 分片上传：切片、断点续传、秒传、合并校验
export function createUpload({ chunkSize = 1024, hash } = {}) {
  const sessions = new Map();
  const done = new Map();
  const h = hash ?? ((s) => {
    let x = 0x811c9dc5;
    const str = String(s);
    for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; }
    return x.toString(16);
  });
  return {
    // 秒传：内容哈希已经存在就直接返回
    begin(fileHash, totalBytes) {
      if (done.has(fileHash)) return { ok: true, instant: true, url: done.get(fileHash) };
      if (!(totalBytes >= 0)) return { ok: false, reason: 'bad_size' };
      const chunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
      sessions.set(fileHash, { totalBytes, chunks, received: new Set(), bytes: 0 });
      return { ok: true, instant: false, chunks };
    },
    // 收到一片：重复片要忽略，越界片要拒绝
    put(fileHash, index, data) {
      const s = sessions.get(fileHash);
      if (!s) return { ok: false, reason: 'no_session' };
      if (!Number.isInteger(index) || index < 0 || index >= s.chunks) return { ok: false, reason: 'bad_index' };
      if (s.received.has(index)) return { ok: false, reason: 'duplicate' };
      s.received.add(index);
      s.bytes += String(data).length;
      return { ok: true, received: s.received.size, total: s.chunks };
    },
    // 合并前确认片数齐了，否则会得到残缺文件
    finish(fileHash) {
      const s = sessions.get(fileHash);
      if (!s) return { ok: false, reason: 'no_session' };
      const missing = [];
      for (let i = 0; i < s.chunks; i++) if (!s.received.has(i)) missing.push(i);
      if (missing.length) return { ok: false, reason: 'incomplete', missing };
      const url = `/files/${h(fileHash)}`;
      done.set(fileHash, url);
      sessions.delete(fileHash);
      return { ok: true, url };
    },
    progress(fileHash) {
      const s = sessions.get(fileHash);
      if (!s) return null;
      return { received: s.received.size, total: s.chunks, ratio: s.received.size / s.chunks };
    },
    has(fileHash) { return done.has(fileHash); },
  };
}
