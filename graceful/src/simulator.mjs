
// 发布流程重放模拟器：把「LB 健康检查摘除延迟 + 进程停机状态机 + 在途请求 + 长连接」
// 放进同一个 1ms 步进的确定性时钟里。全程无随机数、无墙钟，
// 同一份配置重放任意次，502 次数逐项相同。
//
// 三种停机策略对照：
//   naive      收到信号立刻退出（现状：掐断在途 + LB 摘除延迟内继续转发）
//   noHealth   跳过健康检查切换，直接停止接新连接（缺第二层）
//   graceful   完整四阶段：翻健康检查 -> 等摘除 -> 停新连接 -> 排空/p99/长连接兜底
//
// 502 分三类计数：
//   cut        进程退出时还没跑完的在途请求（被掐断）
//   lbRejected LB 判定摘除/进程死亡后，新到达但无后端可接的请求
//   forced     p99 或长连接时长兜底强制关闭
export function simulateDeployment(cfg) {
  const {
    strategy = 'graceful',
    healthIntervalMs = 100,   // LB 健康检查周期
    drainMs = 200,            // 摘除等待，规则上 = healthIntervalMs × 2
    p99Ms = 1000,
    maxConnMs = 1000,
    requestEveryMs = 10,      // 周期流量：每 10ms 一个请求
    requestDurationMs = 30,   // 确定性请求耗时
    longConnections = [],     // [{ id, startMs, durationMs }] 不主动结束的长连接
    beginAt = 500,            // 收到 SIGTERM 的时刻（对齐检查周期边界）
    durationMs = 3000,
  } = cfg;

  let phase = 'running';      // running -> unhealthy -> draining -> closed(dead)
  let unhealthyAt = -1;
  let deadAt = -1;
  let lbOutAt = -1;           // LB 实际摘除、停止转发的时刻
  const inflight = new Map(); // id -> 完成时刻
  const conns = new Map();    // id -> 接入时刻
  const arrivals = new Set();
  for (let t = 0; t * requestEveryMs < durationMs; t++) arrivals.add(t * requestEveryMs);
  for (const c of longConnections) arrivals.add(c.startMs);

  const stats = { cut: 0, lbRejected: 0, forced: 0, total: 0, phaseChanges: [] };
  let seq = 0;

  const setPhase = (p, t) => {
    phase = p;
    stats.phaseChanges.push({ phase: p, at: t });
  };

  for (let t = 0; t < durationMs; t++) {
    // 本实例死亡后流量由新实例接管，不再计入本实例的 502。
    if (phase === 'dead') break;

    // 1) 在途请求正常跑完（进程还活着才可能完成）。
    if (phase !== 'dead') {
      for (const [id, finishAt] of inflight) {
        if (finishAt <= t) inflight.delete(id);
      }
    }

    // 2) 停机策略推进。
    if (t === beginAt && strategy === 'naive') {
      stats.cut += inflight.size;          // 立刻退出，在途全掐
      inflight.clear();
      deadAt = t;
      setPhase('dead', t);
    }
    if (t === beginAt && strategy !== 'naive') {
      if (strategy === 'noHealth') {
        setPhase('draining', t);           // 跳过健康检查切换
      } else {
        setPhase('unhealthy', t);
        unhealthyAt = t;
      }
    }
    if (phase === 'unhealthy' && strategy === 'graceful' && t - unhealthyAt >= drainMs) {
      setPhase('draining', t);             // 摘除窗口等满，停新连接；LB 摘除只由探针驱动
    }
    if (phase === 'draining') {
      // p99 兜底：任一在途请求年龄超限，强制退出。
      for (const [, finishAt] of inflight) {
        if (t - (finishAt - requestDurationMs) >= p99Ms) {
          stats.forced += inflight.size;   // 强制关闭单独计数，不再计入 cut
          inflight.clear();
          deadAt = t;
          setPhase('dead', t);
          break;
        }
      }
      // 长连接按连接时长强制关。
      if (phase === 'draining') {
        for (const [id, startedAt] of conns) {
          if (t - startedAt >= maxConnMs) {
            stats.forced += 1;
            conns.delete(id);
          }
        }
      }
      // 排空完成：普通请求与长连接都归零。
      if (phase === 'draining' && inflight.size === 0 && conns.size === 0) {
        deadAt = t;
        setPhase('dead', t);
      }
    }

    // 3) LB 健康检查：周期边界采样，只认健康检查端点。
    //    unhealthy（端点返 503）或 dead（连不上）算失败，下一轮摘除；
    //    draining 是进程内部状态，探针看不到，不构成额外摘除通道。
    if (t % healthIntervalMs === 0 && lbOutAt === -1) {
      const probeFailed = phase === 'dead' || phase === 'unhealthy';
      if (probeFailed) lbOutAt = t + healthIntervalMs; // 一轮检查后生效
    }

    // 4) 新到达请求过 LB，再决定进程接不接。
    if (arrivals.has(t)) {
      const longConn = longConnections.find((c) => c.startMs === t);
      const lbOut = lbOutAt !== -1 && t >= lbOutAt;
      if (lbOut) {
        // LB 已摘除：流量转给其他健康实例，不计本实例 502。
        stats.total += 1;
        continue;
      }
      // LB 仍在转发，但进程已死：连接失败 -> 502。
      if (phase === 'dead') {
        stats.lbRejected += 1;
        stats.total += 1;
        continue;
      }
      if (longConn) {
        if (phase === 'running' || phase === 'unhealthy') conns.set(longConn.id, t);
        else stats.lbRejected += 1;       // draining：进程不接、LB 还没摘 -> 502
        stats.total += 1;
        continue;
      }
      if (phase === 'running' || phase === 'unhealthy') {
        inflight.set(`r${seq++}`, t + requestDurationMs);
      } else {
        stats.lbRejected += 1;             // draining：进程不接、LB 还没摘 -> 502
      }
      stats.total += 1;
    }
  }

  // 模拟结束仍未跑完的，算掐断。
  stats.cut += inflight.size;
  stats.total502 = stats.cut + stats.lbRejected + stats.forced;
  stats.deadAt = deadAt;
  stats.lbOutAt = lbOutAt;
  return stats;
}
