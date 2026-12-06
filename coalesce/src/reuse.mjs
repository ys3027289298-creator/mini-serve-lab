// 复用关系台账：合并时每个请求（含等待者）都独立留痕，
// 记录「它复用了哪一次真实请求」，并支持从发起者反查所有复用它的等待者。
//
// 事故前日志只记录合并后那一次真实请求，等待者没有独立记录，
// 排障时只能看到一个用户的痕迹，而实际受影响的是多个租户/用户。
//
// 保留期 retentionMs 由排查窗口（investigation window）定出：
// 超过窗口的关系惰性清除 + 可显式 prune，避免进程内台账无限增长。

export function createReuseIndex({
  retentionMs = 24 * 60 * 60 * 1000, // 默认保留 24h；生产按排查窗口显式传入
  investigationWindowMs,             // 语义别名：排查窗口即保留期
  now = () => Date.now(),
  maxRecords = 200_000,
} = {}) {
  const ttl = investigationWindowMs ?? retentionMs;
  const requests = new Map(); // requestId -> 记录
  const waitersByLeader = new Map(); // leaderId -> Set<waiterId>
  const edges = []; // { leaderId, waiterId, key, api, at }
  const violations = []; // 合并层租户校验等隔离事件

  function expired(rec, at) {
    const ts = rec.joinedAt ?? rec.at ?? at;
    return ttl > 0 && at - ts > ttl;
  }

  // 惰性清扫：任何读写前调用，过期记录与其反查边一并移除
  function prune(at = now()) {
    for (const [id, rec] of requests) {
      if (expired(rec, at)) {
        requests.delete(id);
        if (rec.role === 'leader' || rec.leaderId == null) {
          waitersByLeader.delete(id);
        }
        if (rec.leaderId) {
          waitersByLeader.get(rec.leaderId)?.delete(id);
        }
      }
    }
    for (let i = edges.length - 1; i >= 0; i--) {
      if (at - edges[i].at > ttl) edges.splice(i, 1);
    }
    for (let i = violations.length - 1; i >= 0; i--) {
      if (at - violations[i].at > ttl) violations.splice(i, 1);
    }
    // 硬上限兜底：极端流量下按最旧淘汰
    if (requests.size > maxRecords) {
      const excess = requests.size - maxRecords;
      let n = 0;
      for (const id of requests.keys()) {
        requests.delete(id);
        n++;
        if (n >= excess) break;
      }
    }
    return requests.size;
  }

  // 每个参与请求（发起者与等待者）都登记一条独立记录
  function recordRequest(entry) {
    prune();
    const at = now();
    const rec = {
      id: entry.id,
      role: entry.role ?? 'unknown', // 'leader' | 'waiter' | 'isolated'
      api: entry.api ?? null,
      key: entry.key ?? null,
      tenant: entry.tenant ?? null,
      traceId: entry.traceId ?? null,
      outcome: entry.outcome ?? 'arrived',
      leaderId: entry.leaderId ?? null,
      joinedAt: entry.joinedAt ?? at,
      settledAt: null,
      ...entry,
    };
    rec.joinedAt = entry.joinedAt ?? at;
    requests.set(rec.id, rec);
    return rec;
  }

  // 登记一条「等待者 -> 发起者」的复用关系，并建反向索引
  function recordReuse({ leaderId, waiterId, key = null, api = null, at = now() } = {}) {
    prune(at);
    const edge = { leaderId, waiterId, key, api, at };
    edges.push(edge);
    if (!waitersByLeader.has(leaderId)) waitersByLeader.set(leaderId, new Set());
    waitersByLeader.get(leaderId).add(waiterId);
    const w = requests.get(waiterId);
    if (w) {
      w.leaderId = leaderId;
      w.role = 'waiter';
      w.key = key ?? w.key;
      w.api = api ?? w.api;
    }
    return edge;
  }

  function mark(id, patch = {}) {
    const rec = requests.get(id);
    if (!rec) return null;
    Object.assign(rec, patch);
    if (patch.outcome != null && patch.outcome !== 'arrived') rec.settledAt = now();
    return rec;
  }

  function recordViolation(entry) {
    prune();
    const v = { at: now(), ...entry };
    violations.push(v);
    return v;
  }

  // 反查：从一次真实请求（发起者）找到所有复用它的等待者记录
  function reusedBy(leaderId) {
    prune();
    const ids = waitersByLeader.get(leaderId);
    if (!ids) return [];
    return [...ids].map((id) => requests.get(id)).filter(Boolean);
  }

  // 反查 id 列表（轻量，只要 id）
  function reusedByIds(leaderId) {
    prune();
    return [...(waitersByLeader.get(leaderId) ?? [])];
  }

  // 正查：一个等待者复用了哪一次发起请求
  function reusedFrom(waiterId) {
    prune();
    const rec = requests.get(waiterId);
    if (!rec?.leaderId) return null;
    return requests.get(rec.leaderId) ?? null;
  }

  function get(id) {
    prune();
    return requests.get(id) ?? null;
  }

  return {
    recordRequest,
    recordReuse,
    mark,
    recordViolation,
    reusedBy,
    reusedByIds,
    reusedFrom,
    get,
    prune,
    // 关系边（复用拓扑）
    relations: () => {
      prune();
      return edges.map((e) => ({ ...e }));
    },
    // 全部参与请求记录（日志主体）
    all: () => {
      prune();
      return [...requests.values()].map((r) => ({ ...r }));
    },
    requests: () => {
      prune();
      return [...requests.values()].map((r) => ({ ...r }));
    },
    violations: () => {
      prune();
      return violations.map((v) => ({ ...v }));
    },
    get size() {
      prune();
      return requests.size;
    },
    get edgeCount() {
      prune();
      return edges.length;
    },
    get violationCount() {
      prune();
      return violations.length;
    },
    get retentionMs() {
      return ttl;
    },
  };
}

// 把台账记录投影成现有 trail 模块可消费的日志条目形状
// （id/method/path/status/durMs/traceId + 复用关系字段 reuseOf/role）
export function toTrailEntries(records, { pathOf } = {}) {
  return records.map((r) => ({
    id: r.id,
    traceId: r.traceId ?? undefined,
    path: pathOf ? pathOf(r.api) : r.api ?? undefined,
    durMs: r.settledAt && r.joinedAt ? r.settledAt - r.joinedAt : undefined,
    role: r.role,
    reuseOf: r.leaderId ?? null,
    outcome: r.outcome,
    tenant: r.tenant ?? undefined,
  }));
}
