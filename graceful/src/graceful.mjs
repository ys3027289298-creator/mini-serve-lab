
// 优雅停机状态机。
//
// 停机顺序（每一步都不能跳，跳了就会有 502）：
//   1. 健康检查先置为不健康（running -> unhealthy），此时仍处理在途请求；
//   2. 等负载均衡摘除（drainMs，建议 = 健康检查周期 × 2），期间 LB 不再转新请求；
//   3. 摘除完成后停止接新连接（unhealthy -> draining），accept 一律拒绝；
//   4. 等在途请求跑完：归零则干净退出；请求年龄超过 p99 则强制退出并记日志。
//
// 长连接（SSE/WebSocket）不会“跑完”，单独计数，按连接时长 maxConnMs 强制关闭。
//
// now/logger 均可注入：用固定时钟重放同一段发布流程，结果（含 502 次数）完全一致。
export function createShutdown({
  drainMs = 1000,          // LB 摘除等待：健康检查周期 × 2
  p99Ms = 30000,           // 在途请求最长等待：请求耗时 p99
  maxConnMs = 30000,       // 长连接最长保留：按连接时长强制关
  now = () => Date.now(),
  logger = { warn: (...a) => console.warn(...a) },
} = {}) {
  let phase = 'running';           // running -> unhealthy -> draining -> closed
  let unhealthyAt = 0;
  let inflight = 0;
  const reqStartedAt = [];         // 每个在途请求的接入时刻，用于按请求年龄判 p99
  const longConns = new Map();     // 长连接：id -> 接入时刻

  const forceClose = (reason, connId) => {
    const abandoned = inflight + longConns.size;
    logger.warn({
      msg: 'graceful_shutdown_force_close',
      reason,                  // 'p99_exceeded' | 'conn_age_exceeded'
      connId: connId || null,
      overdueRequests: inflight,
      longConnections: longConns.size,
      at: now(),
    });
    longConns.clear();
    reqStartedAt.length = 0;
    inflight = 0;
    phase = 'closed';
    return { phase, clean: false, reason, abandoned };
  };

  return {
    get phase() { return phase; },

    // 健康检查端点读这个：unhealthy/draining/closed 都应返回 503
    healthy() { return phase === 'running'; },

    // 普通请求。unhealthy 阶段仍放行（LB 摘流前已转发的请求要接住）；
    // draining 起不再接新连接。
    accept() {
      if (phase === 'running' || phase === 'unhealthy') {
        inflight++;
        reqStartedAt.push(now());
        return { ok: true };
      }
      if (phase === 'draining') return { ok: false, reason: 'draining' };
      return { ok: false, reason: 'shutting_down' };
    },

    done() {
      if (inflight > 0) {
        inflight--;
        reqStartedAt.shift();
      }
      return inflight;
    },

    // 长连接单独计数，不并入 inflight —— 它不会“跑完”，不能用请求数判零。
    acceptLong(id) {
      if (phase === 'running' || phase === 'unhealthy') {
        longConns.set(id, now());
        return { ok: true };
      }
      return { ok: false, reason: phase === 'draining' ? 'draining' : 'shutting_down' };
    },

    endLong(id) { return longConns.delete(id); },

    // 收到 SIGTERM/SIGINT：第一步只翻健康检查，不拒绝请求。
    begin() {
      if (phase !== 'running') return { ok: false, reason: 'already' };
      phase = 'unhealthy';
      unhealthyAt = now();
      return { ok: true };
    },

    // 推进状态机，由定时器或测试的固定时钟驱动。
    tick() {
      // 第二步：等满 LB 摘除窗口才停止接新连接。短于 2×周期会漏掉一轮检查。
      if (phase === 'unhealthy') {
        if (now() - unhealthyAt >= drainMs) {
          phase = 'draining';
        } else {
          return { phase };
        }
      }

      if (phase !== 'draining') return { phase };

      // 第四步：在途请求与长连接都归零才干净退出。
      if (inflight === 0 && longConns.size === 0) {
        phase = 'closed';
        return { phase, clean: true };
      }

      // 上限等待 1：普通请求按“请求年龄 > p99”强制退出，
      // 不等最后那千分之一的慢请求拖住整个发布。
      const t = now();
      if (reqStartedAt.some((startedAt) => t - startedAt >= p99Ms)) {
        return forceClose('p99_exceeded');
      }

      // 上限等待 2：长连接按连接时长强制关。
      for (const [id, startedAt] of longConns) {
        if (t - startedAt >= maxConnMs) return forceClose('conn_age_exceeded', id);
      }

      return { phase, inflight, longConnections: longConns.size };
    },

    onClose(fn) { this._hooks = this._hooks || []; this._hooks.push(fn); return this._hooks.length; },

    // 关闭钩子按注册逆序跑，像栈一样。
    async close() {
      const order = [];
      for (const fn of [...(this._hooks || [])].reverse()) {
        await fn();
        order.push(fn.name || 'hook');
      }
      phase = 'closed';
      return order;
    },

    get inflight() { return inflight; },
    get longConnectionCount() { return longConns.size; },
  };
}
