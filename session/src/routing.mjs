
// 多机房会话读写路由：强一致数据不能走「就近机房缓存」读。
//
// 题目复盘：会话数据在主库，读取走就近机房缓存；两个机房的缓存各自 TTL 过期、
// 互不同步。用户被路由到不同机房时看到的会话状态不同——确定性的复现形态是：
// 主库发生踢出/登出后，TTL 短的机房缓存先回源发现失效（办公室掉线），
// TTL 长的机房缓存仍拿着旧快照判有效（回家又好了）。
//
// 两种正确落地：
//   primary-pin  —— 会话的读/写固定路由到主库（主路径不经过机房本地缓存）；
//   centralized  —— 会话状态放中心化共享存储（单一权威，各机房直连），语义同上。
// nearest-cache 是题目里的错误部署，保留为对照并量化其视图不一致率。

export const ROUTING_POLICIES = Object.freeze({
  PRIMARY_PIN: 'primary-pin',
  CENTRALIZED: 'centralized',
  NEAREST_CACHE: 'nearest-cache',
});

export function createDcSessionTopology({
  primary,
  dcs = [{ id: 'dc-a', cacheTtlMs: 30 }, { id: 'dc-b', cacheTtlMs: 60 }],
  policy = ROUTING_POLICIES.PRIMARY_PIN,
  now = () => Date.now(),
} = {}) {
  if (!primary) throw new Error('createDcSessionTopology 需要注入权威会话存储 primary');
  const dcConfig = new Map(dcs.map((d) => [d.id, d]));
  // 每个机房一份互不同步的本地缓存：dcId -> Map(sessionId -> { at, snap })
  const caches = new Map(dcs.map((d) => [d.id, new Map()]));
  const events = [];

  function record(e) { events.push(e); }

  // 登录/写入一律落在权威存储（主库或中心化存储）。
  function login(userId, meta = {}) {
    const id = primary.create(userId, meta);
    record({ kind: 'write-login', at: now(), sessionId: id, userId });
    return id;
  }

  // 踢出/登出/改密后 destroyAll 都是对权威存储的写。
  function revoke(sessionId) {
    const ok = primary.destroy(sessionId);
    record({ kind: 'write-revoke', at: now(), sessionId, ok });
    return ok;
  }
  function revokeAll(userId) {
    const n = primary.destroyAll(userId);
    record({ kind: 'write-revoke-all', at: now(), userId, n });
    return n;
  }

  function primaryVerdict(sessionId) {
    const s = primary.peek(sessionId);
    return s ? { authenticated: true, userId: s.userId, expireAt: s.expireAt }
             : { authenticated: false, reason: 'session-invalid' };
  }

  function cacheGet(dcId, sessionId) {
    const cache = caches.get(dcId);
    if (!cache) throw new Error(`未知机房: ${dcId}`);
    const e = cache.get(sessionId);
    if (!e) return null;
    const ttl = dcConfig.get(dcId).cacheTtlMs;
    if (now() - e.at >= ttl) { cache.delete(sessionId); return null; } // 各自过期
    return e.snap;
  }

  function cachePut(dcId, sessionId, snap) {
    caches.get(dcId).set(sessionId, { at: now(), snap });
  }

  // 一次会话读裁决。返回 { verdict, servedBy, mismatch }；
  // mismatch = 本机房视图与权威主库真值不一致（只可能出现在 nearest-cache）。
  function read(sessionId, { dcId } = {}) {
    if (!dcConfig.has(dcId)) throw new Error(`未知机房: ${dcId}`);
    const truth = primaryVerdict(sessionId);

    if (policy === ROUTING_POLICIES.PRIMARY_PIN || policy === ROUTING_POLICIES.CENTRALIZED) {
      // 固定路由到权威：每次都是主库真值，没有本地缓存副本参与裁决。
      record({ kind: 'read', at: now(), dcId, servedBy: policy === 'primary-pin' ? 'primary' : 'central', authenticated: truth.authenticated });
      return { verdict: truth, servedBy: 'authoritative', mismatch: false };
    }

    // nearest-cache：先看本机房缓存，新鲜就直接用快照，不回源、不跨机房同步。
    const cached = cacheGet(dcId, sessionId);
    let verdict;
    let servedBy;
    if (cached) {
      const stillInsideSnapshotTtl = cached.expireAt > now();
      verdict = stillInsideSnapshotTtl
        ? { authenticated: true, userId: cached.userId }
        : { authenticated: false, reason: 'expired' };
      servedBy = 'dc-cache';
    } else {
      verdict = truth;
      servedBy = 'primary-readthrough';
      if (truth.authenticated) {
        const s = primary.peek(sessionId);
        cachePut(dcId, sessionId, { authenticated: true, userId: truth.userId, expireAt: s.expireAt });
      }
    }
    const mismatch = verdict.authenticated !== truth.authenticated;
    record({
      kind: 'read', at: now(), dcId, servedBy,
      cachedAuthenticated: cached ? cached.authenticated : null,
      truthAuthenticated: truth.authenticated,
      verdictAuthenticated: verdict.authenticated,
      mismatch,
    });
    return { verdict, servedBy, mismatch, truth };
  }

  // 诊断用：两个机房此刻对同一 session 的视图是否一致（题目症状的直接度量）。
  function viewsAcrossDcs(sessionId) {
    return dcs.map((d) => {
      const r = read(sessionId, { dcId: d.id });
      return { dcId: d.id, authenticated: r.verdict.authenticated, mismatch: r.mismatch, servedBy: r.servedBy };
    });
  }

  function cacheSize(dcId) { return caches.get(dcId).size; }
  function mismatchCount() { return events.filter((e) => e.kind === 'read' && e.mismatch).length; }
  function readCount() { return events.filter((e) => e.kind === 'read').length; }

  return { policy, dcs, login, revoke, revokeAll, read, viewsAcrossDcs, cacheSize, mismatchCount, readCount, events };
}
