
// 分片上传：切片、断点续传、秒传、合并校验
const MB = 1024 * 1024;

// 分片大小是文件大小的纯函数：同一份文件重传多少次，划分都相同。
// 档位依据 s* ≈ B·√(t0/λ)（请求开销 F·t0/s 与重传期望损失 λFs/B² 之和取最小），
// 有线 ~10MB/s 算出几十 MB，移动网络低一档；代价曲线在最优点附近很平，取档足够。
export function chunkSizeFor(totalBytes) {
  if (!(totalBytes >= 0)) return 4 * MB;
  if (totalBytes > 4 * 1024 * MB) return 64 * MB;
  if (totalBytes > 512 * MB) return 32 * MB;
  if (totalBytes > 64 * MB) return 8 * MB;
  return 4 * MB;
}

export function createUpload({ chunkSize, hash } = {}) {
  const sessions = new Map(); // sessionId -> 会话；按会话隔离，同文件并发上传互不覆盖
  const done = new Map();     // fileHash -> url，秒判依据只有内容哈希
  const bySize = new Map();   // totalBytes -> [{ mtime, fileHash }]，秒传粗筛用
  let seq = 0;
  const h = hash ?? ((s) => {
    let x = 0x811c9dc5;
    const str = String(s);
    for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; }
    return x.toString(16);
  });
  const sizeOf = (totalBytes) => chunkSize ?? chunkSizeFor(totalBytes);
  const missingOf = (s) => {
    const missing = [];
    for (let i = 0; i < s.chunks; i++) if (!s.received.has(i)) missing.push(i);
    return missing;
  };
  return {
    // 粗筛：只凭大小和修改时间判断「可能已有」，命中才值得算完整哈希。
    // 误判只多算一次哈希，漏判只多传一次，两个方向都不会错传。
    preflight(totalBytes, mtime) {
      const cands = bySize.get(totalBytes) ?? [];
      const maybe = cands.some((c) => c.mtime == null || mtime == null || c.mtime === mtime);
      return { ok: true, maybe };
    },
    // 秒传：内容哈希已经存在就直接返回；否则签发新会话
    begin(fileHash, totalBytes, mtime) {
      if (done.has(fileHash)) return { ok: true, instant: true, url: done.get(fileHash) };
      if (!(totalBytes >= 0)) return { ok: false, reason: 'bad_size' };
      const cs = sizeOf(totalBytes);
      const chunks = Math.max(1, Math.ceil(totalBytes / cs));
      const sessionId = `${h(fileHash)}-${++seq}`;
      sessions.set(sessionId, { fileHash, totalBytes, mtime, chunkSize: cs, chunks, received: new Set(), bytes: 0 });
      return { ok: true, instant: false, sessionId, chunks, chunkSize: cs };
    },
    // 收到一片：越界片拒绝；重复片幂等返回（重试友好），不重复计数
    put(sessionId, index, data) {
      const s = sessions.get(sessionId);
      if (!s) return { ok: false, reason: 'no_session' };
      if (!Number.isInteger(index) || index < 0 || index >= s.chunks) return { ok: false, reason: 'bad_index' };
      if (s.received.has(index)) return { ok: true, already: true, received: s.received.size, total: s.chunks };
      s.received.add(index);
      s.bytes += String(data).length;
      return { ok: true, received: s.received.size, total: s.chunks };
    },
    // 断点续传：客户端重进后查缺哪些片，从缺的开始补
    progress(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return { received: s.received.size, total: s.chunks, ratio: s.received.size / s.chunks, missing: missingOf(s) };
    },
    // 合并前确认片数齐了；同文件另一个会话已合并过就直接复用结果
    finish(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return { ok: false, reason: 'no_session' };
      if (done.has(s.fileHash)) { sessions.delete(sessionId); return { ok: true, url: done.get(s.fileHash) }; }
      const missing = missingOf(s);
      if (missing.length) return { ok: false, reason: 'incomplete', missing };
      const url = `/files/${h(s.fileHash)}`;
      done.set(s.fileHash, url);
      const list = bySize.get(s.totalBytes) ?? [];
      list.push({ mtime: s.mtime, fileHash: s.fileHash });
      bySize.set(s.totalBytes, list);
      sessions.delete(sessionId);
      return { ok: true, url };
    },
    has(fileHash) { return done.has(fileHash); },
  };
}
