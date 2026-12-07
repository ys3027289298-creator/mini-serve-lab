// 历史记录回放、阈值/窗口标定、全局 vs 分区对比的纯计算层。
// 全部函数只依赖输入记录与参数，不读时钟、不碰随机数；
// 同一份记录重复评估得到相同结果（测试中有双跑深相等校验）。

import { createZonedBreaker, selectProbeTargets } from './zoned.mjs';
import { createGlobalBreaker } from './global.mjs';

export const SIM_DEFAULTS = {
  cooldownMs: 10_000, // 熔断后多久开始第一轮探针
  probeIntervalMs: 5_000, // 探针轮间隔
  maxProbeRounds: 1_200, // 保护上限（100 分钟）
};

export const DEFAULT_RATIO_CANDIDATES = [0.25, 1 / 3, 0.4, 0.5, 0.6, 2 / 3, 0.75, 0.9];
export const DEFAULT_WINDOW_CANDIDATES = [10_000, 20_000, 30_000, 60_000, 120_000];

export function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function quantileSorted(sortedAsc, q) {
  if (!sortedAsc.length) return null;
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (pos - lo);
}

function isRecovered(episode, instanceId, at) {
  // 没有恢复时间记录的实例视为全程健康（未受影响）。
  const rec = episode.recoveredAt?.[instanceId];
  return rec === undefined ? true : at >= rec;
}

function zoneSizeMap(breaker, policy) {
  if (policy === 'zoned') {
    const snap = breaker.snapshot();
    const map = {};
    for (const z of breaker.zoneIds) map[z] = snap[z].size;
    return map;
  }
  const map = {};
  for (const id of breaker.instances) {
    const z = id.includes('-') ? id.slice(0, id.indexOf('-')) : '*';
    map[z] = (map[z] ?? 0) + 1;
  }
  return map;
}

// 只回放请求观测，得到首次熔断判定（标定误判率/漏判率用，不含探针）。
export function driveEpisode(episode, policy, options = {}) {
  const breaker = policy === 'global' ? createGlobalBreaker(options) : createZonedBreaker(options);
  const events = [...episode.events].sort((a, b) => a.t - b.t);
  for (const e of events) {
    breaker.record(e);
    breaker.evaluate(e.t);
  }
  const opens = breaker.trace.filter((d) => d.action === 'open');
  return { breaker, firstOpen: opens[0] ?? null, opens };
}

// 完整单集回放：请求判定 + 按记录中的恢复时间线驱动探针轮。
// 探针结果是记录恢复标签的确定性函数（固定取样、固定节奏），不是随机模拟。
export function simulateEpisode(episode, policy, options = {}, simOptions = {}) {
  const sim = { ...SIM_DEFAULTS, ...simOptions };
  const { breaker, firstOpen, opens } = driveEpisode(episode, policy, options);
  const probeTrace = [];
  let closeDecision = null;

  if (firstOpen) {
    let at = firstOpen.t + sim.cooldownMs;
    for (let round = 0; round < sim.maxProbeRounds; round += 1) {
      if (policy === 'global') {
        // 旧做法：只探一个固定实例，探通即整体恢复。
        const target = breaker.probeInstance;
        const ok = isRecovered(episode, target, at);
        const d = breaker.probeRound(at, [{ instance: target, ok }]);
        probeTrace.push(d);
        if (d.action === 'close') {
          closeDecision = d;
          break;
        }
      } else {
        const snap = breaker.snapshot();
        const openZones = breaker.zoneIds.filter((z) => snap[z].status === 'open');
        if (!openZones.length) {
          closeDecision = breaker.trace.filter((d) => d.action === 'close').at(-1) ?? null;
          break;
        }
        let allClosed = true;
        for (const zone of openZones) {
          const ids = snap[zone].instances;
          const failedIds = (episode.affected ?? []).filter((id) => ids.includes(id));
          const targets = selectProbeTargets({
            zoneIds: ids,
            failedIds,
            minRatio: options.probeRatio ?? 0.3,
          });
          const results = targets.map((id) => ({ instance: id, ok: isRecovered(episode, id, at) }));
          const d = breaker.probeRound(zone, at, results);
          probeTrace.push(d);
          if (d.action !== 'close') allClosed = false;
        }
        if (allClosed) {
          closeDecision = breaker.trace.filter((d) => d.action === 'close').at(-1) ?? null;
          break;
        }
      }
      at += sim.probeIntervalMs;
    }
  }

  const affectedZones = [...new Set(episode.events.map((e) => e.zone).filter((z) => z && z !== '*'))];
  const sizes = zoneSizeMap(breaker, policy);
  let unhealthyAtClose = 0;
  let affectedSize = 0;
  if (closeDecision) {
    for (const z of affectedZones) {
      const size = sizes[z] ?? 0;
      affectedSize += size;
      const ids = policy === 'zoned'
        ? breaker.snapshot()[z]?.instances ?? []
        : breaker.instances.filter((id) => id.startsWith(`${z}-`));
      for (const id of ids) {
        if (!isRecovered(episode, id, closeDecision.t)) unhealthyAtClose += 1;
      }
    }
  }

  const blastInstances = firstOpen
    ? policy === 'global'
      ? firstOpen.fleet
      : opens.reduce((sum, d) => sum + d.size, 0)
    : 0;
  const delays = firstOpen ? [firstOpen.t - episode.start] : [];

  return {
    episodeId: episode.id,
    label: episode.label,
    policy,
    tripped: Boolean(firstOpen),
    firstTripAt: firstOpen ? firstOpen.t : null,
    detectionDelayMs: firstOpen ? firstOpen.t - episode.start : null,
    openScopes: opens.map((d) => d.zone ?? d.scope),
    blastInstances,
    openCount: opens.length,
    closeAt: closeDecision ? closeDecision.t : null,
    probeRounds: probeTrace.length,
    recovery: closeDecision
      ? {
          closeAt: closeDecision.t,
          affectedZones,
          affectedSize,
          unhealthyAtClose,
          premature: unhealthyAtClose > 0,
          probed: closeDecision.probed ?? (policy === 'global' ? 1 : null),
          required: closeDecision.required ?? (policy === 'global' ? 1 : null),
        }
      : null,
    delaySample: delays,
    trace: breaker.trace,
  };
}

export function summarizeRows(rows, policy) {
  const jitter = rows.filter((r) => r.label === 'jitter');
  const outage = rows.filter((r) => r.label === 'outage');
  const falseTrips = jitter.filter((r) => r.tripped);
  const detected = outage.filter((r) => r.tripped);
  const delays = detected.map((r) => r.detectionDelayMs).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const blasts = rows.filter((r) => r.tripped).map((r) => r.blastInstances);
  return {
    policy,
    totalEpisodes: rows.length,
    jitterEpisodes: jitter.length,
    falseTrips: falseTrips.length,
    falsePositiveRate: jitter.length ? falseTrips.length / jitter.length : 0,
    falseTripIds: falseTrips.map((r) => r.episodeId),
    outageEpisodes: outage.length,
    detectedOutages: detected.length,
    detectionRate: outage.length ? detected.length / outage.length : 0,
    missedOutageIds: outage.filter((r) => !r.tripped).map((r) => r.episodeId),
    detectionDelayMs: {
      mean: mean(delays),
      median: quantileSorted(delays, 0.5),
      p90: quantileSorted(delays, 0.9),
      max: delays.length ? delays[delays.length - 1] : null,
    },
    blastInstances: { max: blasts.length ? Math.max(...blasts) : 0, mean: mean(blasts) },
    prematureRecoveries: rows.filter((r) => r.tripped && r.recovery?.premature).length,
    rows,
  };
}

export function evaluateHistory(history, policy, options = {}, simOptions = {}) {
  // 记录自带拓扑时作为默认拓扑；调用方显式传入的 zones/zoneSizes/instances 优先。
  const topology = history?.meta?.zoneSizes
    ? { zoneSizes: history.meta.zoneSizes }
    : history?.zones ? { zones: history.zones } : {};
  const mergedOptions = { ...topology, ...options };
  const rows = history.episodes.map((ep) => simulateEpisode(ep, policy, mergedOptions, simOptions));
  return summarizeRows(rows, policy);
}

// 阈值档标定：每个候选比例重放全部记录，统计误熔断（jitter 被熔）与漏判（outage 未熔）。
export function calibrateThresholds(history, { windowMs = 30_000, anchor = 0, candidates = DEFAULT_RATIO_CANDIDATES } = {}) {
  return candidates.map((threshold) => {
    const summary = evaluateHistory(history, 'zoned', { windowMs, anchor, ratioThreshold: threshold });
    return {
      threshold,
      thresholdLabel: Number.isInteger(threshold) ? String(threshold) : threshold.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''),
      falseTrips: summary.falseTrips,
      falsePositiveRate: summary.falsePositiveRate,
      detectedOutages: summary.detectedOutages,
      outageEpisodes: summary.outageEpisodes,
      missed: summary.outageEpisodes - summary.detectedOutages,
      meanDelayMs: summary.detectionDelayMs.mean,
      medianDelayMs: summary.detectionDelayMs.median,
    };
  });
}

// 选档规则（与叙述的决策口径一致并补齐可判定的约束）：
// 1) 先要求全召回——所有真实 outage 都必须被捕获（否则阈值高到永不熔断，
//    “误熔断最少”会退化成“什么都不做”）；
// 2) 在全召回档位中取误熔断次数最少；
// 3) 并列时取平均探测延迟更小（熔断更快，故障扩散更短）；
// 4) 再并列取更低阈值（更早动作）。
export function selectThreshold(table) {
  const eligible = table.filter((r) => r.missed === 0);
  const pool = eligible.length ? eligible : table;
  return [...pool].sort((a, b) =>
    a.falseTrips - b.falseTrips
    || (a.meanDelayMs ?? Infinity) - (b.meanDelayMs ?? Infinity)
    || a.threshold - b.threshold)[0];
}

// 窗口（快/慢）标定：固定选定阈值，比较不同窗口长度的误伤与探测延迟。
export function calibrateWindows(history, { threshold = 0.5, anchor = 0, candidates = DEFAULT_WINDOW_CANDIDATES } = {}) {
  return candidates.map((windowMs) => {
    const summary = evaluateHistory(history, 'zoned', { windowMs, anchor, ratioThreshold: threshold });
    const row = {
      windowMs,
      falseTrips: summary.falseTrips,
      falsePositiveRate: summary.falsePositiveRate,
      missed: summary.outageEpisodes - summary.detectedOutages,
      meanDelayMs: summary.detectionDelayMs.mean,
      medianDelayMs: summary.detectionDelayMs.median,
    };
    // 透明成本模型：一次误熔断记 W_FP 个成本单位；
    // 真实故障每平均延迟 1 秒记 W_DELAY 个单位（扩散代价随时间增长）。
    row.cost = windowCost(row, { fpWeight: 100, delayWeightPerSec: 1 });
    return row;
  });
}

export function windowCost(row, { fpWeight = 100, delayWeightPerSec = 1 } = {}) {
  return row.falseTrips * fpWeight + ((row.meanDelayMs ?? 0) / 1000) * delayWeightPerSec;
}

export function selectWindow(table) {
  return [...table].sort((a, b) => a.cost - b.cost || a.windowMs - b.windowMs)[0];
}

// 两种做法在同一份记录、同一窗口下的完整对比。
export function comparePolicies(history, { zonedOptions = {}, globalOptions = {} } = {}) {
  const zoned = evaluateHistory(history, 'zoned', zonedOptions);
  const global = evaluateHistory(history, 'global', globalOptions);
  return { zoned, global };
}
