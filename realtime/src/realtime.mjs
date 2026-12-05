
// realtime：实时看板「偶尔不更新、刷新一下就好」的完整修法。
// 三层对策，正好对应排查链路的三段：
// 1) 心跳间隔按「链路代理空闲超时的最小值」的一半定（60s 超时 -> 30s 心跳），
//    业务低谷几分钟无事件时连接也不会被代理当空闲掐掉；
// 2) 断线重连必须带 Last-Event-ID，服务端从该 id 之后断点补推；
//    补推条数 ≈ 断线时长 / 平均事件间隔，条数上限由「补推能接受的传输延迟」反推，
//    超过上限或游标已不在保留窗口，就提示客户端全量刷新，而不是补一段造成数据跳变；
// 3) 事件放在所有副本共享的追加事件日志里（或按用户 id 粘性路由），
//    重连被负载均衡甩到任意副本都能补出同一段序列。
// 末尾附长连接推送与客户端轮询的两轴（实时性 / 连接成本）打分选型。

// ================= 三个结论的口径常量 =================

// 实测链路里最严的代理空闲超时是 60s（可能有多级代理，取最小值，不能按最长的那个定）
export const PROXY_IDLE_TIMEOUT_MS = 60_000;

// 心跳间隔规则：h <= 空闲超时 / 2。60s 超时配 30s 心跳，
// 即使一次心跳丢失或迟到一个周期，连接仍有大约一个周期的余量，不会被掐。
export const HEARTBEAT_SAFETY_RATIO = 0.5;
export const HEARTBEAT_INTERVAL_MS = Math.floor(PROXY_IDLE_TIMEOUT_MS * HEARTBEAT_SAFETY_RATIO); // 30000

// 客户端看门狗：连续 2 个心跳周期没收到任何字节（含心跳注释帧），就判定连接半开、主动重连
export const CLIENT_WATCHDOG_FACTOR = 2;
export const CLIENT_WATCHDOG_MS = HEARTBEAT_INTERVAL_MS * CLIENT_WATCHDOG_FACTOR; // 60000

// 补推量估算口径：平均事件间隔线上应从事件时间戳实测（averageIntervalMs），
// 这里给规划默认值；断线时长按约一个代理空闲超时估（检测半开 + 重连）。
export const AVG_EVENT_INTERVAL_MS = 5_000;
export const OUTAGE_PLAN_MS = PROXY_IDLE_TIMEOUT_MS;

// 补推上限口径：补推要在可接受的传输延迟内完成（2s），单事件编码+刷写保守按 20ms 计，
// 于是上限 = floor(2000 / 20) = 100 条。超过就全量刷新。
export const REPLAY_BUDGET_MS = 2_000;
export const REPLAY_EVENT_COST_MS = 20;
export const REPLAY_MAX_EVENTS = replayCapFromDelayBudget({
  budgetMs: REPLAY_BUDGET_MS,
  perEventMs: REPLAY_EVENT_COST_MS,
});

// 结论三：事件存储的位置——共享追加日志，而不是任一副本的进程内存
export const EVENT_STORE_LOCATION = 'shared-append-only-log';
// 传输选型结论：看板这种「事件驱动、要求秒级以内」的场景选长连接推送（SSE）
export const TRANSPORT_CHOICE = 'push-sse';

// 三个结论的单一出处，自检与外部核对都引用这里
export const CONCLUSIONS = Object.freeze({
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  replayMaxEvents: REPLAY_MAX_EVENTS,
  eventStoreLocation: EVENT_STORE_LOCATION,
  transport: TRANSPORT_CHOICE,
});

const round3 = (n) => Math.round(n * 1000) / 1000;

// ================= 一、心跳：按最小代理空闲超时定间隔 =================

// 给定时序上各跳代理的空闲超时，返回安全心跳间隔：最小超时的 ratio（默认一半）向下取整。
// 多代理链路必须取最小值——按最长超时定，最严的那跳照样会掐连接。
export function chooseHeartbeatIntervalMs(idleTimeoutsMs, { ratio = HEARTBEAT_SAFETY_RATIO } = {}) {
  const list = (Array.isArray(idleTimeoutsMs) ? idleTimeoutsMs : [idleTimeoutsMs])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  if (list.length === 0) throw new RangeError('idleTimeoutsMs 至少需要一个正数超时');
  if (!(ratio > 0 && ratio <= 1)) throw new RangeError('ratio 必须在 (0,1]');
  return Math.max(1, Math.floor(Math.min(...list) * ratio));
}

// 距上次收发流量是否已到发心跳的时刻（心跳帧本身也算流量，会重置代理的空闲计时器）
export function heartbeatDue(intervalMs, now, lastTrafficAt) {
  return Number.isFinite(intervalMs) && intervalMs > 0 && now - lastTrafficAt >= intervalMs;
}

// 客户端半开检测超时：一般取 2 个心跳周期，给一次抖动留余量
export function watchdogTimeoutMs(heartbeatIntervalMs, factor = CLIENT_WATCHDOG_FACTOR) {
  if (!(heartbeatIntervalMs > 0)) throw new RangeError('heartbeatIntervalMs 必须为正数');
  return Math.max(1, Math.round(heartbeatIntervalMs * factor));
}

// 代理空闲计时器的参考模型：上次有字节经过的时刻起算，达到 idleTimeout 就掐断
export function createIdleTimer({ idleTimeoutMs = PROXY_IDLE_TIMEOUT_MS, at = 0 } = {}) {
  if (!(idleTimeoutMs > 0)) throw new RangeError('idleTimeoutMs 必须为正数');
  let lastTrafficAt = at;
  return {
    idleTimeoutMs,
    touch(t) { lastTrafficAt = t; },
    idleFor(t) { return t - lastTrafficAt; },
    killedAt(t) { return t - lastTrafficAt >= idleTimeoutMs; },
  };
}

// 心跳密度的成本侧：每秒每客户端的心跳帧数（间隔越密，流量/耗电越高）
export function heartbeatFramesPerSec(intervalMs, clients = 1) {
  if (!(intervalMs > 0)) throw new RangeError('intervalMs 必须为正数');
  return (clients * 1000) / intervalMs;
}

// 一段安静期内，两种保活/轮询方式各自产生的请求数——低谷时成本对照用
export function quietGapRequests({ quietMs, intervalMs }) {
  if (!(quietMs >= 0) || !(intervalMs > 0)) throw new RangeError('参数非法');
  return Math.floor(quietMs / intervalMs);
}

// ================= 二、补推量估算与条数上限 =================

// 式子：补推条数 ≈ 断线时长 / 平均事件间隔
export function estimateMissingCount(outageMs, avgIntervalMs) {
  if (!(outageMs >= 0)) throw new RangeError('outageMs 不能为负');
  if (!(avgIntervalMs > 0)) throw new RangeError('avgIntervalMs 必须为正数');
  return Math.max(0, Math.round(outageMs / avgIntervalMs));
}

// 从一段事件的时间戳实测平均间隔（毫秒）；样本不足两个点时返回 null，回退到规划默认值
export function averageIntervalMs(events) {
  const ts = (events ?? [])
    .map((e) => Number(e?.at ?? e?.timestamp))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (ts.length < 2) return null;
  let sum = 0;
  for (let i = 1; i < ts.length; i++) sum += ts[i] - ts[i - 1];
  return sum / (ts.length - 1);
}

// 上限由「补推能接受的传输延迟」反推：预算毫秒 / 单条耗时毫秒，向下取整
export function replayCapFromDelayBudget({ budgetMs = REPLAY_BUDGET_MS, perEventMs = REPLAY_EVENT_COST_MS } = {}) {
  if (!(budgetMs > 0) || !(perEventMs > 0)) throw new RangeError('budgetMs 与 perEventMs 必须为正数');
  return Math.max(1, Math.floor(budgetMs / perEventMs));
}

// 重连决策：游标找不到（历史已裁剪/存储换了）或缺失条数超过上限 -> 全量刷新；
// 否则从游标之后补推。注意超上限时绝不能只补最近 cap 条——那会留下缺口，表现为「数据跳了一段」。
export function decideResume({ cursorFound, missing, cap }) {
  if (!cursorFound) return { action: 'full-refresh', reason: 'cursor-missing' };
  if (missing > cap) return { action: 'full-refresh', reason: 'backlog-over-cap', missing, cap };
  return { action: 'replay', reason: 'resume-from-last-id', missing, cap };
}

// ================= 三、共享追加事件日志（事件存储的位置） =================

// 共享事件日志的内存参考实现，接口就是生产里 Redis Streams / Kafka / Postgres 追加表的样子：
// 所有副本连同一个后端，append 只追加、id 按用户单调递增，readAfter 是纯读、
// 无论哪个副本来读、读多少次，同一段都返回同样的有序序列。
export function createSharedEventLog({ now = () => Date.now() } = {}) {
  const streams = new Map(); // userId -> event[]（id 升序）
  const dedupKeys = new Map(); // `${userId}|${dedupKey}` -> id

  const streamOf = (userId) => {
    let s = streams.get(userId);
    if (!s) {
      s = [];
      streams.set(userId, s);
    }
    return s;
  };

  const cloneEvent = (e) => ({ ...e });

  return {
    backend: EVENT_STORE_LOCATION,

    // 追加一条事件。dedupKey 用于发布端幂等：同一业务键重复 append 只产生一条
    append(userId, data, { dedupKey = null, at = now() } = {}) {
      if (dedupKey != null) {
        const key = `${userId}|${dedupKey}`;
        const existedId = dedupKeys.get(key);
        if (existedId != null) {
          const old = streamOf(userId).find((e) => e.id === existedId);
          return { ...cloneEvent(old), deduplicated: true };
        }
      }
      const s = streamOf(userId);
      const event = Object.freeze({ id: s.length + 1, userId, data, at });
      s.push(event);
      if (dedupKey != null) dedupKeys.set(`${userId}|${dedupKey}`, event.id);
      return cloneEvent(event);
    },

    // 游标是否仍在保留窗口内。空游标（首次订阅）不算丢失
    hasCursor(userId, lastId) {
      if (lastId === null || lastId === undefined || lastId === '') return true;
      return streamOf(userId).some((e) => String(e.id) === String(lastId));
    },

    // 核心补推读：返回 id 严格大于 lastId 的全部事件，按 id 升序；
    // lastId 找不到时返回空数组（调用方据 hasCursor 判 cursor-missing）
    readAfter(userId, lastId) {
      const s = streamOf(userId);
      if (lastId === null || lastId === undefined || lastId === '') return s.map(cloneEvent);
      const idx = s.findIndex((e) => String(e.id) === String(lastId));
      return idx < 0 ? [] : s.slice(idx + 1).map(cloneEvent);
    },

    // 闭区间段读 [fromId, toId]，供「同一段重放两次」之类的校验
    readSegment(userId, fromId, toId) {
      const from = Number(fromId);
      const to = Number(toId);
      return streamOf(userId)
        .filter((e) => e.id >= from && e.id <= to)
        .map(cloneEvent);
    },

    last(userId) {
      const s = streamOf(userId);
      return s.length ? cloneEvent(s[s.length - 1]) : null;
    },

    size(userId) {
      return streamOf(userId).length;
    },

    ids(userId) {
      return streamOf(userId).map((e) => e.id);
    },
  };
}

// 副本本地内存日志：与共享日志同接口、但是每个副本各自一份。
// 这是线上故障里的拓扑——粘性路由且副本不故障时碰巧可用；
// 重连漂到别的副本、或副本重启/故障后，历史就无从补起。测试用它复现反例。
export function createReplicaLocalLog({ replicaId, now = () => Date.now() } = {}) {
  const inner = createSharedEventLog({ now });
  return { ...inner, backend: `replica-local-memory:${replicaId}`, replicaId };
}

// 重连规划：把「游标 + 断线时长 + 上限」翻译成一个确定动作。
// 纯函数式地读日志，不修改任何状态，所以同一输入调用任意次结果一致。
export function resumeFrom(log, {
  userId,
  lastEventId = null,
  outageMs = OUTAGE_PLAN_MS,
  avgIntervalMs = AVG_EVENT_INTERVAL_MS,
  cap = REPLAY_MAX_EVENTS,
  perEventMs = REPLAY_EVENT_COST_MS,
} = {}) {
  const hasCursor = lastEventId === null || lastEventId === undefined || lastEventId === ''
    ? true
    : log.hasCursor(userId, lastEventId);
  const events = log.readAfter(userId, lastEventId);
  const decision = decideResume({ cursorFound: hasCursor, missing: events.length, cap });
  const estimatedBacklog = estimateMissingCount(outageMs, avgIntervalMs);

  if (decision.action === 'full-refresh') {
    return {
      action: 'full-refresh',
      reason: decision.reason,
      userId,
      lastEventId: lastEventId ?? null,
      missing: events.length,
      cap,
      estimatedBacklog,
    };
  }

  return {
    action: 'replay',
    reason: decision.reason,
    userId,
    lastEventId: lastEventId ?? null,
    events,
    missing: events.length,
    cap,
    estimatedBacklog,
    // 按单条成本估算的补推传输延迟，应 <= 预算
    replayDelayMs: events.length * perEventMs,
    nextLastEventId: events.length ? events[events.length - 1].id : (lastEventId ?? null),
  };
}

// ================= 四、多副本路由与集群 =================

// FNV-1a 32 位哈希：稳定、无随机，同一 userId 永远映射同一副本
export function fnv1a(str) {
  let h = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// 按用户 id 粘性路由：静态副本集合上的稳定取模
export function stickyReplica(userId, replicaIds) {
  if (!Array.isArray(replicaIds) || replicaIds.length === 0) throw new RangeError('replicaIds 不能为空');
  return replicaIds[fnv1a(userId) % replicaIds.length];
}

// 重连路由。
// - shared 拓扑：事件在共享日志，LB 把连接分到哪个副本都能补推，historyAvailable 恒 true；
// - sticky 拓扑：按 userId 粘回原副本（其本地内存里有历史）；粘的副本故障就漂移，
//   此时落到的副本只有自己的本地内存，historyAvailable=false——这正是粘性方案的软肋。
export function routeReconnect({ userId, replicaIds, mode = EVENT_STORE_LOCATION, failedReplicaIds = [], preferredReplicaId = null } = {}) {
  if (!Array.isArray(replicaIds) || replicaIds.length === 0) throw new RangeError('replicaIds 不能为空');
  const failed = new Set(failedReplicaIds);

  if (mode === 'shared-append-only-log') {
    const healthy = replicaIds.filter((r) => !failed.has(r));
    if (healthy.length === 0) {
      // 共享存储还在，但没有健康副本承接连接：服务不可用，不能假装补推成功
      return { mode, replicaId: null, sticky: false, failover: false, historyAvailable: false };
    }
    const replicaId = preferredReplicaId && healthy.includes(preferredReplicaId)
      ? preferredReplicaId
      : healthy[0];
    return { mode, replicaId, sticky: false, failover: false, historyAvailable: true };
  }

  const target = stickyReplica(userId, replicaIds);
  if (!failed.has(target)) {
    return { mode: 'sticky', replicaId: target, sticky: true, failover: false, historyAvailable: true };
  }
  const fallback = replicaIds.find((r) => !failed.has(r)) ?? null;
  return {
    mode: 'sticky',
    replicaId: fallback,
    sticky: true,
    failover: true,
    stuckReplica: target,
    historyAvailable: false,
  };
}

// 集群参考模型：多个无状态副本 + 一个共享日志（默认拓扑）。
// mode='sticky' 时额外给每个副本挂一份本地内存日志，用于对照粘性路由的边界。
export function createCluster({
  replicaIds = ['r1', 'r2', 'r3'],
  mode = EVENT_STORE_LOCATION,
  log = createSharedEventLog(),
  now = () => Date.now(),
} = {}) {
  const localLogs = new Map(replicaIds.map((id) => [id, createReplicaLocalLog({ replicaId: id, now })]));

  return {
    mode,
    replicaIds: [...replicaIds],
    log,

    // 正常发布：写共享存储——这是多副本下补推能成立的前提
    publish(userId, data, opts) {
      return log.append(userId, data, opts);
    },

    // 反例拓扑专用：事件只进某个副本的进程内存
    publishToReplica(replicaId, userId, data, opts) {
      const local = localLogs.get(replicaId);
      if (!local) throw new RangeError(`未知副本 ${replicaId}`);
      return local.append(userId, data, opts);
    },

    localLog(replicaId) {
      return localLogs.get(replicaId) ?? null;
    },

    route(userId, opts = {}) {
      return routeReconnect({ userId, replicaIds, mode, ...opts });
    },

    // 客户端重连的服务端入口：先路由，再用对应存储做断点补推规划
    reconnect({ userId, lastEventId = null, failedReplicaIds = [], preferredReplicaId = null, ...replayOpts } = {}) {
      const route = this.route(userId, { failedReplicaIds, preferredReplicaId });
      if (!route.replicaId) {
        return { route, plan: { action: 'unavailable', reason: 'no-healthy-replica', userId } };
      }
      const store = mode === EVENT_STORE_LOCATION ? log : (localLogs.get(route.replicaId) ?? log);
      const plan = resumeFrom(store, { userId, lastEventId, ...replayOpts });
      return { route, plan };
    },

    // 全量刷新时的快照来源：生产里是读模型/数据库当前态；参考模型取日志末条
    snapshot(userId) {
      return log.last(userId);
    },
  };
}

// 看板客户端参考模型：维护「最后收到的事件 id」游标，接收去重保序，重连时把游标带出去
export function createDashboardClient({ userId } = {}) {
  let lastEventId = null;
  const ids = [];
  const frames = [];

  return {
    userId,
    get lastEventId() { return lastEventId; },
    receivedIds() { return [...ids]; },
    receivedEvents() { return frames.map((e) => ({ ...e })); },

    // 收下一批事件：id 单调去重（重放与在线推送重叠时不重复入账），游标只前进
    deliver(batch) {
      for (const e of batch ?? []) {
        const id = Number(e?.id);
        if (lastEventId !== null && Number.isFinite(id) && id <= Number(lastEventId)) continue;
        ids.push(e.id);
        frames.push({ ...e });
        lastEventId = e.id;
      }
      return this;
    },

    // 重连：HTTP/SSE 握手时带 Last-Event-ID（浏览器 EventSource 会自动带 lastEventId 头）
    reconnect(cluster, opts = {}) {
      const result = cluster.reconnect({ userId, lastEventId, ...opts });
      if (result.plan.action === 'replay') {
        this.deliver(result.plan.events);
        return { outcome: 'replayed', ...result };
      }
      if (result.plan.action === 'full-refresh') {
        const snap = cluster.snapshot(userId);
        this.fullRefresh(snap);
        return { outcome: 'full-refresh', ...result, snapshot: snap };
      }
      return { outcome: result.plan.action, ...result };
    },

    // 全量刷新 = 用户手动刷新的自动化版本：清空增量序列，用最新快照重建并对齐游标
    fullRefresh(snapshotEvent) {
      ids.length = 0;
      frames.length = 0;
      lastEventId = null;
      if (snapshotEvent && snapshotEvent.id != null) {
        ids.push(snapshotEvent.id);
        frames.push({ ...snapshotEvent });
        lastEventId = snapshotEvent.id;
      }
      return this;
    },
  };
}

// ================= 五、传输方式对照：实时性 vs 连接成本 =================

// 两种候选传输的参考画像（口径写在字段里，便于按实际网络调参）
export const TRANSPORT_PROFILES = Object.freeze({
  'push-sse': {
    label: '长连接推送（SSE）',
    latencyMs: 100, // 事件产生即推，期望端到端延迟（调度 + 一次网络量级）
    note: '一条常驻连接/客户端，有事件才发数据，30s 一帧心跳保活',
  },
  polling: {
    label: '客户端轮询',
    pollIntervalMs: 5_000, // 轮询间隔：越小越实时，但请求量线性上涨
    rttMs: 50,
    note: '客户端定时拉取，平均要等半个轮询周期；低谷全是空轮询',
  },
});

// 计算一种传输在给定规模下的两项原始指标：期望延迟（实时性，越低越好）、
// 服务端每秒处理量（连接成本，越低越好）。
export function transportMetrics(kind, {
  clients = 10_000,
  fleetEventRatePerSec = 20,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  pollIntervalMs = TRANSPORT_PROFILES.polling.pollIntervalMs,
  rttMs = TRANSPORT_PROFILES.polling.rttMs,
  pushLatencyMs = TRANSPORT_PROFILES['push-sse'].latencyMs,
} = {}) {
  const profile = TRANSPORT_PROFILES[kind];
  if (!profile) throw new RangeError(`未知传输方式：${kind}`);

  if (kind === 'push-sse') {
    const heartbeatPerSec = heartbeatFramesPerSec(heartbeatIntervalMs, clients);
    const loadPerSec = heartbeatPerSec + fleetEventRatePerSec;
    return {
      kind,
      label: profile.label,
      latencyMs: pushLatencyMs,
      loadPerSec: round3(loadPerSec),
      connections: clients,
      detail: `常驻连接 ${clients} 条；心跳 ${round3(heartbeatPerSec)} 帧/s + 事件扇出 ${fleetEventRatePerSec} 帧/s`,
    };
  }

  const pollPerSec = clients * 1000 / pollIntervalMs;
  const latencyMs = pollIntervalMs / 2 + rttMs; // 事件在两次轮询之间均匀到达的平均等待
  return {
    kind,
    label: profile.label,
    latencyMs: round3(latencyMs),
    loadPerSec: round3(pollPerSec),
    connections: 0,
    detail: `每秒 ${round3(pollPerSec)} 次轮询请求；平均延迟 = ${pollIntervalMs}/2 + ${rttMs}`,
  };
}

// 两轴归一化打分：每轴用「候选最优值 / 本方案值」映射到 (0,1]，再按权重加权；
// 实时性权重默认更高（看板的核心诉求是及时）。返回按总分降序的排名。
export function rankTransports(metricsList, { realtimeWeight = 0.6 } = {}) {
  if (!(realtimeWeight >= 0 && realtimeWeight <= 1)) throw new RangeError('realtimeWeight 必须在 [0,1]');
  const costWeight = 1 - realtimeWeight;
  const minLatency = Math.min(...metricsList.map((m) => m.latencyMs));
  const minLoad = Math.min(...metricsList.map((m) => m.loadPerSec));
  return metricsList
    .map((m) => {
      const realtimeScore = round3(minLatency / m.latencyMs);
      const costScore = round3(minLoad / m.loadPerSec);
      return {
        ...m,
        realtimeScore,
        costScore,
        score: round3(realtimeWeight * realtimeScore + costWeight * costScore),
      };
    })
    .sort((a, b) => b.score - a.score);
}

// 选型入口：默认看板画像下长连接推送在实时性和成本两项上都优于轮询
export function chooseTransport(params = {}) {
  const kinds = params.kinds ?? [TRANSPORT_CHOICE, 'polling'];
  const metrics = kinds.map((k) => transportMetrics(k, params));
  const ranked = rankTransports(metrics, params);
  return { winner: ranked[0].kind, ranked };
}
