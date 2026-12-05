
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONCLUSIONS,
  HEARTBEAT_INTERVAL_MS,
  CLIENT_WATCHDOG_MS,
  REPLAY_MAX_EVENTS,
  REPLAY_BUDGET_MS,
  PROXY_IDLE_TIMEOUT_MS,
  chooseHeartbeatIntervalMs,
  heartbeatDue,
  watchdogTimeoutMs,
  createIdleTimer,
  heartbeatFramesPerSec,
  quietGapRequests,
  estimateMissingCount,
  averageIntervalMs,
  replayCapFromDelayBudget,
  decideResume,
  createSharedEventLog,
  createReplicaLocalLog,
  resumeFrom,
  fnv1a,
  stickyReplica,
  routeReconnect,
  createCluster,
  createDashboardClient,
  transportMetrics,
  rankTransports,
  chooseTransport,
} from '../src/realtime.mjs';

// ---------- 结论常量 ----------

test('结论一：60s 代理空闲超时配 30s 心跳', () => {
  assert.equal(PROXY_IDLE_TIMEOUT_MS, 60_000);
  assert.equal(HEARTBEAT_INTERVAL_MS, 30_000);
  assert.equal(CONCLUSIONS.heartbeatIntervalMs, 30_000);
});

test('验收口径：三个结论落在题设锚点的两成容差内', () => {
  assert.ok(Math.abs(CONCLUSIONS.heartbeatIntervalMs - 30_000) / 30_000 <= 0.2);
  assert.ok(Math.abs(CONCLUSIONS.replayMaxEvents - 100) / 100 <= 0.2);
  assert.equal(CONCLUSIONS.eventStoreLocation, 'shared-append-only-log');
  assert.equal(CONCLUSIONS.transport, 'push-sse');
});

test('结论二：补推上限由延迟预算反推为 100 条', () => {
  assert.equal(replayCapFromDelayBudget({ budgetMs: 2_000, perEventMs: 20 }), 100);
  assert.equal(REPLAY_MAX_EVENTS, 100);
});

// ---------- 心跳间隔 ----------

test('单超时输入也按一半取值', () => {
  assert.equal(chooseHeartbeatIntervalMs(60_000), 30_000);
});

test('多级代理按最小空闲超时定间隔，不按最长的那个', () => {
  assert.equal(chooseHeartbeatIntervalMs([60_000, 45_000, 90_000]), 22_500);
  assert.equal(chooseHeartbeatIntervalMs([120_000, 60_000]), 30_000);
});

test('心跳间隔满足「小于等于空闲超时一半」的安全规则', () => {
  for (const t of [60_000, 45_000, 30_000]) {
    const h = chooseHeartbeatIntervalMs([t]);
    assert.ok(h * 2 <= t, `timeout=${t} heartbeat=${h}`);
  }
});

test('非法超时列表抛 RangeError', () => {
  assert.throws(() => chooseHeartbeatIntervalMs([]), RangeError);
  assert.throws(() => chooseHeartbeatIntervalMs([0, -1]), RangeError);
});

test('到间隔才发心跳，边界用 >=', () => {
  assert.equal(heartbeatDue(30_000, 30_000, 0), true);
  assert.equal(heartbeatDue(30_000, 29_999, 0), false);
  assert.equal(heartbeatDue(30_000, 120_000, 90_000), true);
});

test('客户端看门狗取两个心跳周期', () => {
  assert.equal(watchdogTimeoutMs(30_000), 60_000);
  assert.equal(CLIENT_WATCHDOG_MS, 60_000);
});

test('心跳密度随间隔变密而升高（流量/耗电成本）', () => {
  const sparse = heartbeatFramesPerSec(30_000, 10_000);
  const dense = heartbeatFramesPerSec(10_000, 10_000);
  assert.ok(dense > sparse * 2);
  assert.equal(Math.round(sparse), 333);
});

test('三分钟低谷：5s 轮询产生 36 次空请求，30s 心跳只有 6 帧', () => {
  assert.equal(quietGapRequests({ quietMs: 180_000, intervalMs: 5_000 }), 36);
  assert.equal(quietGapRequests({ quietMs: 180_000, intervalMs: 30_000 }), 6);
});

test('端到端：安静期有 30s 心跳时代理不掐连接，无心跳 60s 即被掐', () => {
  const withHb = createIdleTimer({ idleTimeoutMs: 60_000, at: 0 });
  withHb.touch(0);
  for (const hb of [30_000, 60_000, 90_000, 120_000, 150_000, 180_000]) withHb.touch(hb);
  assert.equal(withHb.killedAt(180_000), false);
  assert.equal(withHb.idleFor(180_000), 0);

  const noHb = createIdleTimer({ idleTimeoutMs: 60_000, at: 0 });
  assert.equal(noHb.killedAt(59_999), false);
  assert.equal(noHb.killedAt(60_000), true);
});

// ---------- 补推量估算与上限 ----------

test('补推条数 = 断线时长 / 平均事件间隔', () => {
  assert.equal(estimateMissingCount(60_000, 5_000), 12);
  assert.equal(estimateMissingCount(30_000, 10_000), 3);
});

test('估算条数随断线变长而增、随平均间隔变大而减', () => {
  assert.ok(estimateMissingCount(120_000, 5_000) > estimateMissingCount(60_000, 5_000));
  assert.ok(estimateMissingCount(60_000, 2_000) > estimateMissingCount(60_000, 10_000));
});

test('平均间隔从事件时间戳实测', () => {
  assert.equal(averageIntervalMs([{ at: 0 }, { at: 1_000 }, { at: 3_000 }]), 1_500);
  assert.equal(averageIntervalMs([{ at: 0 }]), null);
  assert.equal(averageIntervalMs([]), null);
});

test('上限随延迟预算增大、随单条成本减小', () => {
  assert.equal(replayCapFromDelayBudget({ budgetMs: 1_000, perEventMs: 50 }), 20);
  assert.ok(replayCapFromDelayBudget({ budgetMs: 4_000, perEventMs: 20 }) > REPLAY_MAX_EVENTS);
});

test('决策：游标丢失或积压超上限 -> 全量刷新；范围内 -> 补推', () => {
  assert.deepEqual(decideResume({ cursorFound: false, missing: 0, cap: 100 }),
    { action: 'full-refresh', reason: 'cursor-missing' });
  assert.deepEqual(decideResume({ cursorFound: true, missing: 101, cap: 100 }),
    { action: 'full-refresh', reason: 'backlog-over-cap', missing: 101, cap: 100 });
  assert.equal(decideResume({ cursorFound: true, missing: 100, cap: 100 }).action, 'replay');
  assert.equal(decideResume({ cursorFound: true, missing: 12, cap: 100 }).action, 'replay');
});

// ---------- 共享事件日志与确定性重放 ----------

test('共享日志按用户单调分配 id，追加返回事件副本', () => {
  const log = createSharedEventLog();
  const e1 = log.append('u1', { v: 1 });
  const e2 = log.append('u1', { v: 2 });
  log.append('u2', { v: 9 });
  assert.equal(e1.id, 1);
  assert.equal(e2.id, 2);
  assert.deepEqual(log.ids('u1'), [1, 2]);
  assert.deepEqual(log.ids('u2'), [1]);
  assert.equal(log.backend, 'shared-append-only-log');
});

test('readAfter 只返回游标之后的有序序列', () => {
  const log = createSharedEventLog();
  for (let i = 1; i <= 5; i++) log.append('u', { i });
  assert.deepEqual(log.readAfter('u', 2).map((e) => e.id), [3, 4, 5]);
  assert.deepEqual(log.readAfter('u', null).map((e) => e.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(log.readAfter('u', '2').map((e) => e.id), [3, 4, 5]);
  assert.deepEqual(log.readAfter('u', 99), []);
});

test('同一段断线重放两次得到完全相同的事件序列（核心验收）', () => {
  const log = createSharedEventLog();
  for (let i = 1; i <= 30; i++) log.append('u', { i });
  const first = log.readAfter('u', 10);
  const second = log.readAfter('u', 10);
  assert.deepEqual(second, first);
  assert.deepEqual(second.map((e) => e.id), first.map((e) => e.id));

  const p1 = resumeFrom(log, { userId: 'u', lastEventId: 10, cap: 100 });
  const p2 = resumeFrom(log, { userId: 'u', lastEventId: 10, cap: 100 });
  assert.equal(p1.action, 'replay');
  assert.deepEqual(p2.events, p1.events);
  assert.deepEqual(p2, p1);

  // 同一段分别喂给两个新客户端，最终看板事件序列一致
  const c1 = createDashboardClient({ userId: 'u' });
  const c2 = createDashboardClient({ userId: 'u' });
  c1.deliver(p1.events);
  c2.deliver(p2.events);
  assert.deepEqual(c1.receivedIds(), c2.receivedIds());
  assert.deepEqual(c1.receivedEvents(), c2.receivedEvents());
});

test('分段区间读也是确定的', () => {
  const log = createSharedEventLog();
  for (let i = 1; i <= 10; i++) log.append('u', { i });
  assert.deepEqual(log.readSegment('u', 3, 7).map((e) => e.id), [3, 4, 5, 6, 7]);
  assert.deepEqual(log.readSegment('u', 3, 7), log.readSegment('u', 3, 7));
});

test('发布幂等：同一 dedupKey 重复 append 不产生重复事件', () => {
  const log = createSharedEventLog();
  const a = log.append('u', { n: 1 }, { dedupKey: 'evt-1' });
  const b = log.append('u', { n: 1 }, { dedupKey: 'evt-1' });
  log.append('u', { n: 2 }, { dedupKey: 'evt-2' });
  assert.equal(b.deduplicated, true);
  assert.equal(b.id, a.id);
  assert.equal(log.size('u'), 2);
});

test('hasCursor 识别字符串/数字游标与空游标', () => {
  const log = createSharedEventLog();
  log.append('u', {});
  assert.equal(log.hasCursor('u', '1'), true);
  assert.equal(log.hasCursor('u', 1), true);
  assert.equal(log.hasCursor('u', 2), false);
  assert.equal(log.hasCursor('u', null), true);
});

// ---------- 重连规划与客户端 ----------

test('resumeFrom：游标之后补推，估算与延迟一并给出', () => {
  const log = createSharedEventLog();
  for (let i = 1; i <= 15; i++) log.append('u', { i }, { at: i * 1000 });
  const plan = resumeFrom(log, { userId: 'u', lastEventId: 5 });
  assert.equal(plan.action, 'replay');
  assert.deepEqual(plan.events.map((e) => e.id), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(plan.missing, 10);
  assert.equal(plan.nextLastEventId, 15);
  assert.equal(plan.estimatedBacklog, 12); // 60s / 5s
  assert.equal(plan.replayDelayMs, 200); // 10 * 20ms，且 <= 2000 预算
  assert.ok(plan.replayDelayMs <= REPLAY_BUDGET_MS);
});

test('积压超过上限：判定全量刷新且不截断补推（避免数据跳段）', () => {
  const log = createSharedEventLog();
  for (let i = 1; i <= 20; i++) log.append('u', { i });
  const plan = resumeFrom(log, { userId: 'u', lastEventId: 1, cap: 5 });
  assert.equal(plan.action, 'full-refresh');
  assert.equal(plan.reason, 'backlog-over-cap');
  assert.equal(plan.missing, 19);
});

test('游标不在日志保留窗口：cursor-missing -> 全量刷新', () => {
  const log = createSharedEventLog();
  log.append('u', { i: 1 });
  const plan = resumeFrom(log, { userId: 'u', lastEventId: 999 });
  assert.equal(plan.action, 'full-refresh');
  assert.equal(plan.reason, 'cursor-missing');
});

test('客户端接收去重保序，重叠帧不会重复推进', () => {
  const c = createDashboardClient({ userId: 'u' });
  c.deliver([{ id: 1 }, { id: 2 }]);
  c.deliver([{ id: 2 }, { id: 3 }]); // 重放重叠的 id2 被丢弃
  assert.deepEqual(c.receivedIds(), [1, 2, 3]);
  assert.equal(c.lastEventId, 3);
});

test('端到端重连：断线期间事件经 Last-Event-ID 补推，序列无缺口', () => {
  const log = createSharedEventLog();
  const cluster = createCluster({ log, replicaIds: ['r1', 'r2', 'r3'] });
  const client = createDashboardClient({ userId: 'board-1' });

  // 断线前客户端已收到 1..3
  for (let i = 1; i <= 3; i++) log.append('board-1', { v: i }, { at: i * 1000 });
  client.deliver(log.readAfter('board-1', null).slice(0, 3));
  assert.equal(client.lastEventId, 3);

  // 断线的几十秒里服务端继续推 4..7（共享日志落盘/共享存储）
  for (let i = 4; i <= 7; i++) log.append('board-1', { v: i }, { at: 10_000 + i * 1000 });

  // 重连被负载均衡分到另一个副本 r3，但它读同一个共享日志
  const result = client.reconnect(cluster, { preferredReplicaId: 'r3' });
  assert.equal(result.outcome, 'replayed');
  assert.equal(result.route.replicaId, 'r3');
  assert.equal(result.route.historyAvailable, true);
  assert.deepEqual(client.receivedIds(), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(client.lastEventId, 7);

  // 再断一次、再重放同一段（从 7 之后又来 8..9），两次重放机制给出一致序列
  for (let i = 8; i <= 9; i++) log.append('board-1', { v: i });
  const again = client.reconnect(cluster, { preferredReplicaId: 'r1' });
  assert.equal(again.outcome, 'replayed');
  assert.deepEqual(client.receivedIds(), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('超上限时客户端按指示全量刷新，游标对齐最新快照', () => {
  const log = createSharedEventLog();
  for (let i = 1; i <= 20; i++) log.append('u', { i });
  const cluster = createCluster({ log });
  const client = createDashboardClient({ userId: 'u' });
  client.deliver([log.readAfter('u', null)[0]]); // 只收到 id1，后续 2..20 都在断线窗口
  const result = client.reconnect(cluster, { cap: 5 });
  assert.equal(result.outcome, 'full-refresh');
  assert.equal(result.plan.reason, 'backlog-over-cap');
  assert.equal(client.lastEventId, 20);
  assert.deepEqual(client.receivedIds(), [20]);
});

test('游标失效时全量刷新并以快照重建', () => {
  const log = createSharedEventLog();
  log.append('u', { i: 1 });
  log.append('u', { i: 2 });
  const cluster = createCluster({ log });
  const client = createDashboardClient({ userId: 'u' });
  client.deliver([{ id: 99, data: 'old' }]); // 旧存储里的游标
  const result = client.reconnect(cluster);
  assert.equal(result.outcome, 'full-refresh');
  assert.equal(result.plan.reason, 'cursor-missing');
  assert.equal(client.lastEventId, 2);
});

// ---------- 多副本路由与存储位置 ----------

test('粘性路由：同一用户稳定落同一副本', () => {
  const ids = ['r1', 'r2', 'r3'];
  assert.equal(stickyReplica('user-a', ids), stickyReplica('user-a', ids));
  assert.equal(routeReconnect({ userId: 'user-a', replicaIds: ids, mode: 'sticky' }).replicaId,
    stickyReplica('user-a', ids));
  assert.equal(typeof fnv1a('x'), 'number');
});

test('共享拓扑：任意副本承接重连都能从共享日志补推', () => {
  const log = createSharedEventLog();
  const cluster = createCluster({ log, replicaIds: ['r1', 'r2', 'r3'], mode: 'shared-append-only-log' });
  log.append('u', { a: 1 });
  for (const replica of ['r1', 'r2', 'r3']) {
    const c = createDashboardClient({ userId: 'u' }); // 新客户端游标为 null，即一条都没收到
    const res = c.reconnect(cluster, { preferredReplicaId: replica });
    assert.equal(res.outcome, 'replayed');
    assert.deepEqual(c.receivedIds(), [1]);
  }
});

test('反例复现：粘性路由 + 副本本地内存，原副本故障漂移后补推无从谈起', () => {
  const ids = ['r1', 'r2', 'r3'];
  let user = 'u0';
  for (let i = 0; i < 200; i++) {
    const cand = `u${i}`;
    if (stickyReplica(cand, ids) === 'r1') { user = cand; break; }
  }
  assert.equal(stickyReplica(user, ids), 'r1');

  const cluster = createCluster({ replicaIds: ids, mode: 'sticky' });
  // 该用户的事件只写在粘性副本 r1 的进程内存里
  cluster.publishToReplica('r1', user, { v: 1 });
  cluster.publishToReplica('r1', user, { v: 2 });
  const client = createDashboardClient({ userId: user });
  client.deliver(cluster.localLog('r1').readAfter(user, null));
  assert.deepEqual(client.receivedIds(), [1, 2]);

  // r1 健康时重连：粘回 r1，断点补推成功
  cluster.publishToReplica('r1', user, { v: 3 });
  const ok = client.reconnect(cluster);
  assert.equal(ok.outcome, 'replayed');
  assert.deepEqual(client.receivedIds(), [1, 2, 3]);

  // r1 故障：LB/路由漂移到 r2，r2 本地没有这个用户的历史
  const fail = client.reconnect(cluster, { failedReplicaIds: ['r1'] });
  assert.equal(fail.route.failover, true);
  assert.equal(fail.route.replicaId, 'r2');
  assert.equal(fail.route.historyAvailable, false);
  assert.equal(fail.outcome, 'full-refresh');
  assert.equal(fail.plan.reason, 'cursor-missing');
});

test('对照：同样的副本故障下，共享存储拓扑补推不受影响', () => {
  const ids = ['r1', 'r2', 'r3'];
  const cluster = createCluster({ replicaIds: ids, mode: 'shared-append-only-log' });
  for (let i = 1; i <= 5; i++) cluster.publish('u', { v: i });
  const client = createDashboardClient({ userId: 'u' });
  client.deliver([cluster.log.readAfter('u', null)[0], cluster.log.readAfter('u', null)[1]]);
  const res = client.reconnect(cluster, { failedReplicaIds: ['r1'], preferredReplicaId: 'r2' });
  assert.equal(res.outcome, 'replayed');
  assert.deepEqual(client.receivedIds(), [1, 2, 3, 4, 5]);
});

test('所有副本都故障时返回 unavailable 而不是假成功', () => {
  const cluster = createCluster({ replicaIds: ['r1'], mode: 'shared-append-only-log' });
  const client = createDashboardClient({ userId: 'u' });
  const res = client.reconnect(cluster, { failedReplicaIds: ['r1'] });
  assert.equal(res.outcome, 'unavailable');
});

// ---------- 传输选型 ----------

test('看板画像下两种传输的原始指标可算且量级合理', () => {
  const push = transportMetrics('push-sse');
  const poll = transportMetrics('polling');
  assert.equal(push.latencyMs, 100);
  assert.equal(poll.latencyMs, 2_550); // 5000/2 + 50
  assert.equal(poll.loadPerSec, 2_000); // 10000 客户端 / 5s
  assert.ok(push.loadPerSec < poll.loadPerSec); // 333 心跳 + 20 事件 ≈ 353
  assert.ok(poll.latencyMs > push.latencyMs * 20);
});

test('打分排序：默认权重下长连接推送胜出', () => {
  const choice = chooseTransport();
  assert.equal(choice.winner, 'push-sse');
  assert.equal(choice.ranked[0].kind, 'push-sse');
  assert.ok(choice.ranked[0].score > choice.ranked[1].score);
  for (const row of choice.ranked) {
    assert.ok(row.realtimeScore > 0 && row.realtimeScore <= 1);
    assert.ok(row.costScore > 0 && row.costScore <= 1);
  }
});

test('传输模型是真权衡：心跳过密且只看成本时轮询反超', () => {
  const choice = chooseTransport({ realtimeWeight: 0, heartbeatIntervalMs: 1_000 });
  assert.equal(choice.winner, 'polling');
  const push = transportMetrics('push-sse', { heartbeatIntervalMs: 1_000 });
  assert.equal(push.loadPerSec, 10_020); // 10000 条/s 心跳 + 20 事件
});

test('未知传输方式抛错', () => {
  assert.throws(() => transportMetrics('websocket-unknown'), RangeError);
  assert.throws(() => rankTransports([], { realtimeWeight: 2 }), RangeError);
});

test('本地日志工厂带副本标识且接口与共享日志一致', () => {
  const local = createReplicaLocalLog({ replicaId: 'r7' });
  assert.equal(local.replicaId, 'r7');
  local.append('u', { x: 1 });
  assert.deepEqual(local.readAfter('u', null).map((e) => e.id), [1]);
});
