// 超时治理场景：超时整定、连接池容量、DNS 后台刷新、环境配置校验与确定性重放。
// 所有计算都是纯函数；重放使用固定事件表，不依赖 Date.now()、Math.random() 或真实网络。

export const SAFETY_FACTOR = 2;
export const DEFAULT_QUANTILE = 0.99;
export const TWENTY_PERCENT = 0.2;

// 题面给出的现场锚点与本次固定回放的口径。
export const CANONICAL_SCENARIO = Object.freeze({
  downstream: 'orders',
  p99Ms: 800,
  observedLegacyTimeoutMs: 3000,
  badStagingTimeoutMs: 300,
  peakConcurrency: 48,
  reuseRate: 0.75,
  dnsTtlMs: 60_000,
  dnsRefreshRatio: 0.75,
  dnsRefreshMs: 45_000,
  connectMs: 250,
  dnsNormalMs: 80,
  dnsSpikeMs: 1800,
  traceDurationMs: 120_000,
});

// 最近秩 p99 样本：98 个普通样本最高 759ms，第 99 个为 800ms，最后一个长尾 1400ms。
export const DOWNSTREAM_SAMPLES = Object.freeze([
  ...Array.from({ length: 98 }, (_, i) => 80 + i * 7),
  800,
  1400,
]);

// 三个交付结论。安全系数取 2：给 p99 右尾一倍余量；连接/DNS 残余开销已由扩池和后台刷新压低。
export const CONCLUSIONS = Object.freeze({
  timeoutMs: Math.ceil(CANONICAL_SCENARIO.p99Ms * SAFETY_FACTOR), // 1600
  poolSize: Math.ceil(CANONICAL_SCENARIO.peakConcurrency / CANONICAL_SCENARIO.reuseRate), // 64
  dnsRefreshMs: Math.floor(CANONICAL_SCENARIO.dnsTtlMs * CANONICAL_SCENARIO.dnsRefreshRatio), // 45000
  placement: 'app-code',
});

export const TOLERANCE_BANDS = Object.freeze({
  timeoutMs: [
    Math.floor(CONCLUSIONS.timeoutMs * (1 - TWENTY_PERCENT)),
    Math.ceil(CONCLUSIONS.timeoutMs * (1 + TWENTY_PERCENT)),
  ],
  poolSize: [
    Math.floor(CONCLUSIONS.poolSize * (1 - TWENTY_PERCENT)),
    Math.ceil(CONCLUSIONS.poolSize * (1 + TWENTY_PERCENT)),
  ],
  dnsRefreshMs: [
    Math.floor(CONCLUSIONS.dnsRefreshMs * (1 - TWENTY_PERCENT)),
    Math.ceil(CONCLUSIONS.dnsRefreshMs * (1 + TWENTY_PERCENT)),
  ],
});

// 同一调用方访问的三个下游画像：阈值必须分别计算，不能共用一个全局值。
export const DOWNSTREAM_POLICY_PROFILES = Object.freeze([
  Object.freeze({ downstream: 'orders', p99Ms: 800 }),
  Object.freeze({ downstream: 'inventory', p99Ms: 250 }),
  Object.freeze({ downstream: 'payments', p99Ms: 1200 }),
]);

export class EnvironmentConfigError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'EnvironmentConfigError';
    this.details = details;
  }
}

// 最近秩百分位：不插值，保证同样样本在任何机器上得到同一个数。
export function nearestRankPercentile(values, quantile = DEFAULT_QUANTILE) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new RangeError('values must be a non-empty array');
  }
  if (!(quantile > 0 && quantile <= 1)) {
    throw new RangeError('quantile must be in (0, 1]');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(quantile * sorted.length);
  return sorted[rank - 1];
}

// 超时阈值 = 下游耗时 p99 × 安全系数；按下游分别调用，不能所有依赖共用一个全局值。
export function recommendTimeoutMs({
  p99Ms,
  samples,
  quantile = DEFAULT_QUANTILE,
  safetyFactor = SAFETY_FACTOR,
  minMs = 1,
} = {}) {
  if (!(safetyFactor >= 1)) throw new RangeError('safetyFactor must be >= 1');
  if (minMs <= 0) throw new RangeError('minMs must be positive');
  const p99 = Number.isFinite(p99Ms)
    ? p99Ms
    : nearestRankPercentile(samples, quantile);
  if (!Number.isFinite(p99) || p99 <= 0) throw new RangeError('p99 must be a positive number');
  return Math.max(minMs, Math.ceil(p99 * safetyFactor));
}

// 为一组下游分别生成阈值；反例是所有下游共用同一个超时，快下游被慢下游拖累。
export function buildTimeoutPolicy(profiles, {
  quantile = DEFAULT_QUANTILE,
  safetyFactor = SAFETY_FACTOR,
  minMs = 1,
  fallbackP99Ms,
  environment = null,
} = {}) {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    throw new RangeError('profiles must be a non-empty array');
  }
  const p99ByDownstream = {};
  const timeoutsByDownstream = {};
  const diagnostics = [];
  for (const profile of profiles) {
    const downstream = profile?.downstream;
    if (!downstream || typeof downstream !== 'string') {
      throw new RangeError('each profile needs a non-empty downstream name');
    }
    const p99 = Number.isFinite(profile.p99Ms)
      ? profile.p99Ms
      : nearestRankPercentile(profile.samples, quantile);
    const timeoutMs = recommendTimeoutMs({
      p99Ms: p99,
      quantile,
      safetyFactor: profile.safetyFactor ?? safetyFactor,
      minMs,
    });
    p99ByDownstream[downstream] = p99;
    timeoutsByDownstream[downstream] = timeoutMs;
    diagnostics.push({ downstream, p99, timeoutMs });
  }
  return {
    environment,
    quantile,
    safetyFactor,
    p99ByDownstream,
    timeoutsByDownstream,
    defaultTimeoutMs: Number.isFinite(fallbackP99Ms)
      ? recommendTimeoutMs({ p99Ms: fallbackP99Ms, safetyFactor, minMs })
      : null,
    diagnostics,
  };
}

// 题面公式：池大小 = 峰值并发 / 复用率。reuseRate 按题面口径取 (0,1]。
export function derivePoolSize({ peakConcurrency, reuseRate } = {}) {
  if (!Number.isInteger(peakConcurrency) || peakConcurrency <= 0) {
    throw new RangeError('peakConcurrency must be a positive integer');
  }
  if (!(typeof reuseRate === 'number' && reuseRate > 0 && reuseRate <= 1)) {
    throw new RangeError('reuseRate must be a number in (0, 1]');
  }
  return Math.ceil(peakConcurrency / reuseRate);
}

// DNS 后台刷新周期必须短于记录的缓存 TTL；取 TTL 的 75%，留出刷新与解析余量。
export function deriveDnsRefreshMs({ ttlMs, ratio = CANONICAL_SCENARIO.dnsRefreshRatio } = {}) {
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError('ttlMs must be a positive integer');
  }
  if (!(ratio > 0 && ratio < 1)) throw new RangeError('ratio must be in (0, 1)');
  const refreshMs = Math.floor(ttlMs * ratio);
  if (refreshMs <= 0 || refreshMs >= ttlMs) {
    throw new RangeError('derived refresh interval must be strictly shorter than ttlMs');
  }
  return refreshMs;
}

export function planDnsRefreshes({ ttlMs, refreshMs, horizonMs }) {
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be positive integer');
  if (!Number.isInteger(refreshMs) || refreshMs <= 0 || refreshMs >= ttlMs) {
    throw new RangeError('refreshMs must be a positive integer shorter than ttlMs');
  }
  if (!Number.isInteger(horizonMs) || horizonMs < 0) throw new RangeError('horizonMs must be a non-negative integer');
  const times = [];
  for (let at = refreshMs; at < horizonMs; at += refreshMs) times.push(at);
  return times;
}

export function withinTwentyPercent(value, reference) {
  return Number.isFinite(value) && Number.isFinite(reference)
    && value >= reference * 0.8 && value <= reference * 1.2;
}

// 配置中心发布前校验：配置声明环境必须等于目标环境，且超时不能低于下游 p99。
// 第二道校验能拦住“生产配置误推预发后被改成 300ms”这类即使环境标对也危险的值。
export function publishTimeoutConfig({ config, targetEnv } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new EnvironmentConfigError('config must be an object');
  }
  if (!targetEnv || typeof targetEnv !== 'string') {
    throw new EnvironmentConfigError('targetEnv must be a non-empty string');
  }
  if (config.environment !== targetEnv) {
    throw new EnvironmentConfigError(
      `refuse publish: config.environment=${String(config.environment)} != targetEnv=${targetEnv}`,
      { configEnvironment: config.environment, targetEnv },
    );
  }
  const timeouts = config.timeoutsByDownstream ?? {};
  const p99ByDownstream = config.p99ByDownstream ?? {};
  for (const [downstream, timeoutMs] of Object.entries(timeouts)) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new EnvironmentConfigError(`invalid timeout for ${downstream}: ${String(timeoutMs)}`, { downstream });
    }
    const p99 = p99ByDownstream[downstream];
    if (Number.isFinite(p99) && timeoutMs < p99) {
      throw new EnvironmentConfigError(
        `refuse publish: ${downstream} timeout ${timeoutMs}ms is below p99 ${p99}ms`,
        { downstream, timeoutMs, p99 },
      );
    }
  }
  return Object.freeze({ ...config, validatedFor: targetEnv });
}

// 应用代码 vs 服务网格：成本越低越好，相关生效范围越大越好；分数越低越优。
export function chooseTimeoutPlacement({
  app = { configCost: 4, effectiveScope: 5, businessAware: true },
  mesh = { configCost: 2, effectiveScope: 3, businessAware: false },
  weights = { configCost: 0.45, scope: 0.55 },
} = {}) {
  const wCost = weights.configCost ?? 0.5;
  const wScope = weights.scope ?? 0.5;
  const score = (option) => {
    if (!option || !Number.isFinite(option.configCost) || !Number.isFinite(option.effectiveScope)) {
      throw new RangeError('placement option requires numeric configCost and effectiveScope');
    }
    if (option.configCost < 1 || option.configCost > 5 || option.effectiveScope < 1 || option.effectiveScope > 5) {
      throw new RangeError('cost and scope must be in [1, 5]');
    }
    const costScore = option.configCost / 5;
    const scopeMissScore = 1 - option.effectiveScope / 5;
    return wCost * costScore + wScope * scopeMissScore;
  };
  const appScore = score(app);
  const meshScore = score(mesh);
  // 等分时选应用代码：本场景必须按下游 p99 和连接/DNS 阶段语义整定。
  const choice = appScore <= meshScore ? 'app-code' : 'service-mesh';
  return {
    app: { ...app, score: appScore },
    mesh: { ...mesh, score: meshScore },
    weights: { configCost: wCost, scope: wScope },
    choice,
    rationale: choice === 'app-code'
      ? '应用代码能按下游分别使用 p99×安全系数，并归因 DNS/连接/排队阶段；配置中心只负责按环境下发。'
      : '当前权重更看重一次性配置成本与全网统一范围，服务网格的外层超时更优；业务级预算仍应在应用内补齐。',
  };
}

// 固定请求段：早期低频基线 + 两组各 48 个同时到达的突发 + 突发后的低频基线。
// 20s 到 70s 之间不放会刷新 DNS 的普通请求，使第二组正好落在 60s TTL 过期点之后，
// 复现缓存过期瞬间所有连接同时解析的尖峰。
export function createScenarioTrace() {
  const requests = [];
  let sequence = 0;
  const add = (at, downstreamMs, group) => {
    requests.push({ id: `req-${String(sequence).padStart(3, '0')}`, sequence, at, downstreamMs, group });
    sequence += 1;
  };

  for (let i = 0; i < 40; i += 1) {
    add(i * 500, DOWNSTREAM_SAMPLES[i % DOWNSTREAM_SAMPLES.length], 'baseline-early');
  }
  for (const [at, group] of [[20_000, 'pool-burst'], [70_000, 'dns-expiry-burst']]) {
    for (let j = 0; j < CANONICAL_SCENARIO.peakConcurrency; j += 1) {
      add(at, 100 + ((j * 137) % 1300), group);
    }
  }
  for (let i = 0; i < 30; i += 1) {
    add(75_000 + i * 1500, DOWNSTREAM_SAMPLES[(i + 40) % DOWNSTREAM_SAMPLES.length], 'baseline-late');
  }
  return requests.sort((a, b) => a.at - b.at || a.sequence - b.sequence);
}

const PHASE_ORDER = ['dns', 'connect', 'queue', 'downstream'];

function dominantPhase(phases) {
  let dominant = 'downstream';
  let best = -1;
  for (const name of PHASE_ORDER) {
    if (phases[name] > best) {
      best = phases[name];
      dominant = name;
    }
  }
  return dominant;
}

// 对固定请求段做确定性的连接池/DNS/超时回放。
// 这是口径明确的离散调度模型：连接按最早可用时间复用；池满后 FIFO 式等待最早释放的连接。
export function replayRequests(requests, plan = {}) {
  if (!Array.isArray(requests) || requests.length === 0) throw new RangeError('requests must be a non-empty array');
  const resolvedPlan = {
    timeoutMs: CONCLUSIONS.timeoutMs,
    poolSize: CONCLUSIONS.poolSize,
    dnsTtlMs: CANONICAL_SCENARIO.dnsTtlMs,
    dnsRefreshMs: null,
    preResolve: false,
    dnsNormalMs: CANONICAL_SCENARIO.dnsNormalMs,
    dnsSpikeMs: CANONICAL_SCENARIO.dnsSpikeMs,
    connectMs: CANONICAL_SCENARIO.connectMs,
    ...plan,
  };
  if (!Number.isInteger(resolvedPlan.poolSize) || resolvedPlan.poolSize <= 0) {
    throw new RangeError('poolSize must be a positive integer');
  }
  if (!Number.isFinite(resolvedPlan.timeoutMs) || resolvedPlan.timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be positive');
  }

  const ordered = [...requests].sort((a, b) => a.at - b.at || a.sequence - b.sequence);
  const groups = new Map();
  for (const req of ordered) {
    if (!groups.has(req.at)) groups.set(req.at, []);
    groups.get(req.at).push(req);
  }

  const connectionAvailableAt = [];
  let createdConnections = 0;
  let lastRefreshIndex = 0;
  const dns = {
    expiresAt: resolvedPlan.preResolve ? resolvedPlan.dnsTtlMs : -Infinity,
  };
  const results = [];

  for (const [at, group] of groups) {
    if (resolvedPlan.dnsRefreshMs) {
      const latestRefresh = Math.floor(at / resolvedPlan.dnsRefreshMs);
      for (let k = lastRefreshIndex + 1; k <= latestRefresh; k += 1) {
        const refreshAt = k * resolvedPlan.dnsRefreshMs;
        if (refreshAt <= at) {
          dns.expiresAt = refreshAt + resolvedPlan.dnsTtlMs;
          lastRefreshIndex = k;
        }
      }
    }

    const dnsFresh = at < dns.expiresAt;
    const dnsMs = dnsFresh
      ? 0
      : (group.length > 1 ? resolvedPlan.dnsSpikeMs : resolvedPlan.dnsNormalMs);
    if (!dnsFresh) dns.expiresAt = at + dnsMs + resolvedPlan.dnsTtlMs;
    const dnsReadyAt = at + dnsMs;

    for (const req of group) {
      let connectMs = 0;
      let queueMs = 0;
      let connReadyAt;
      let allocation = 'reuse-idle';

      const idleIndex = connectionAvailableAt.findIndex((availableAt) => availableAt <= dnsReadyAt);
      if (idleIndex !== -1) {
        connReadyAt = dnsReadyAt;
        connectionAvailableAt[idleIndex] = connReadyAt + req.downstreamMs;
      } else if (createdConnections < resolvedPlan.poolSize) {
        connectMs = resolvedPlan.connectMs;
        connReadyAt = dnsReadyAt + connectMs;
        connectionAvailableAt.push(connReadyAt + req.downstreamMs);
        createdConnections += 1;
        allocation = 'create';
      } else {
        let earliestIndex = 0;
        for (let i = 1; i < connectionAvailableAt.length; i += 1) {
          if (connectionAvailableAt[i] < connectionAvailableAt[earliestIndex]) earliestIndex = i;
        }
        const availableAt = connectionAvailableAt[earliestIndex];
        queueMs = Math.max(0, availableAt - dnsReadyAt);
        connReadyAt = availableAt;
        connectionAvailableAt[earliestIndex] = connReadyAt + req.downstreamMs;
        allocation = 'queue-reuse';
      }

      const elapsedMs = connReadyAt + req.downstreamMs - at;
      const timeoutMs = req.timeoutMs ?? resolvedPlan.timeoutMs;
      const timedOut = elapsedMs > timeoutMs;
      const phases = { dns: dnsMs, connect: connectMs, queue: queueMs, downstream: req.downstreamMs };
      results.push({
        id: req.id,
        at,
        group: req.group,
        allocation,
        phases,
        dnsMs,
        connectMs,
        queueMs,
        downstreamMs: req.downstreamMs,
        elapsedMs,
        timeoutMs,
        timedOut,
        dominant: dominantPhase(phases),
        overMs: timedOut ? elapsedMs - timeoutMs : 0,
      });
    }
  }

  const timeoutResults = results.filter((r) => r.timedOut);
  return {
    total: results.length,
    timeoutCount: timeoutResults.length,
    timeoutIds: timeoutResults.map((r) => r.id),
    dominantCounts: PHASE_ORDER.reduce((acc, name) => {
      acc[name] = timeoutResults.filter((r) => r.dominant === name).length;
      return acc;
    }, {}),
    createdConnections,
    results,
  };
}

export const REPLAY_PLANS = Object.freeze({
  legacy: {
    label: '旧配置：3s 全局超时、池 8、无后台 DNS 刷新',
    timeoutMs: CANONICAL_SCENARIO.observedLegacyTimeoutMs,
    poolSize: 8,
    dnsRefreshMs: null,
    preResolve: false,
  },
  poolFixed: {
    label: '只扩池：池 64，仍无 DNS 后台刷新',
    timeoutMs: CANONICAL_SCENARIO.observedLegacyTimeoutMs,
    poolSize: CONCLUSIONS.poolSize,
    dnsRefreshMs: null,
    preResolve: false,
  },
  dnsFixed: {
    label: '扩池 + 预解析/45s 后台刷新，超时仍为旧 3s',
    timeoutMs: CANONICAL_SCENARIO.observedLegacyTimeoutMs,
    poolSize: CONCLUSIONS.poolSize,
    dnsRefreshMs: CONCLUSIONS.dnsRefreshMs,
    preResolve: true,
  },
  governed: {
    label: '完整整定：1.6s 按 p99×2、池 64、DNS 45s 刷新',
    timeoutMs: CONCLUSIONS.timeoutMs,
    poolSize: CONCLUSIONS.poolSize,
    dnsRefreshMs: CONCLUSIONS.dnsRefreshMs,
    preResolve: true,
  },
});

export function buildReport() {
  const trace = createScenarioTrace();
  const replays = {};
  for (const [name, plan] of Object.entries(REPLAY_PLANS)) {
    replays[name] = replayRequests(trace, plan);
    replays[name].results = undefined; // 报告只保留汇总；详细结果由测试直接调用。
  }

  // 用仍有超时的旧配置段做两次重放：零超时场景无法证明计数稳定性。
  const first = replayRequests(trace, REPLAY_PLANS.legacy);
  const second = replayRequests(trace, REPLAY_PLANS.legacy);
  const replayEqual = first.timeoutCount === second.timeoutCount
    && JSON.stringify(first.timeoutIds) === JSON.stringify(second.timeoutIds);

  const productionConfig = Object.freeze({
    environment: 'production',
    revision: 20261203,
    p99ByDownstream: { orders: CANONICAL_SCENARIO.p99Ms },
    timeoutsByDownstream: { orders: CONCLUSIONS.timeoutMs },
  });
  const safeStagingConfig = Object.freeze({
    environment: 'staging',
    revision: 20261203,
    p99ByDownstream: { orders: CANONICAL_SCENARIO.p99Ms },
    timeoutsByDownstream: { orders: CONCLUSIONS.timeoutMs },
  });
  const badStagingConfig = Object.freeze({
    environment: 'staging',
    revision: 999,
    p99ByDownstream: { orders: CANONICAL_SCENARIO.p99Ms },
    timeoutsByDownstream: { orders: CANONICAL_SCENARIO.badStagingTimeoutMs },
  });

  const deployChecks = {
    correctProduction: publishTimeoutConfig({ config: productionConfig, targetEnv: 'production' }).validatedFor,
    correctStaging: publishTimeoutConfig({ config: safeStagingConfig, targetEnv: 'staging' }).validatedFor,
    wrongTargetRejected: false,
    unsafeTimeoutRejected: false,
    wrongTargetError: null,
    unsafeTimeoutError: null,
  };
  try {
    publishTimeoutConfig({ config: productionConfig, targetEnv: 'staging' });
  } catch (error) {
    deployChecks.wrongTargetRejected = error instanceof EnvironmentConfigError;
    deployChecks.wrongTargetError = error.message;
  }
  try {
    publishTimeoutConfig({ config: badStagingConfig, targetEnv: 'staging' });
  } catch (error) {
    deployChecks.unsafeTimeoutRejected = error instanceof EnvironmentConfigError;
    deployChecks.unsafeTimeoutError = error.message;
  }

  const placement = chooseTimeoutPlacement();
  return {
    generatedBy: 'timeout/src/governance.mjs',
    canonical: CANONICAL_SCENARIO,
    conclusions: CONCLUSIONS,
    toleranceBands: TOLERANCE_BANDS,
    p99FromSamples: nearestRankPercentile(DOWNSTREAM_SAMPLES, DEFAULT_QUANTILE),
    timeoutPolicy: buildTimeoutPolicy(DOWNSTREAM_POLICY_PROFILES),
    traceSize: trace.length,
    replays,
    determinism: {
      plan: 'legacy',
      sameSegmentTwice: replayEqual,
      firstTimeoutCount: first.timeoutCount,
      secondTimeoutCount: second.timeoutCount,
      firstTimeoutIds: first.timeoutIds,
      secondTimeoutIds: second.timeoutIds,
    },
    deployChecks,
    placement,
  };
}

export function renderMarkdown(report = buildReport()) {
  const lines = [];
  lines.push('# 超时治理整定报告');
  lines.push('');
  lines.push('## 三个结论');
  lines.push('');
  lines.push('| 参数 | 结论 | 计算 | ±20% 容差带 |');
  lines.push('| --- | ---: | --- | --- |');
  lines.push(`| 超时阈值 | ${report.conclusions.timeoutMs} ms | p99 ${report.canonical.p99Ms}ms × 安全系数 ${SAFETY_FACTOR} | ${report.toleranceBands.timeoutMs[0]}–${report.toleranceBands.timeoutMs[1]} ms |`);
  lines.push(`| 连接池大小 | ${report.conclusions.poolSize} | 峰值并发 ${report.canonical.peakConcurrency} ÷ 复用率 ${report.canonical.reuseRate} | ${report.toleranceBands.poolSize[0]}–${report.toleranceBands.poolSize[1]} |`);
  lines.push(`| DNS 刷新周期 | ${report.conclusions.dnsRefreshMs / 1000} s | TTL ${report.canonical.dnsTtlMs / 1000}s × ${report.canonical.dnsRefreshRatio}，且短于 TTL | ${report.toleranceBands.dnsRefreshMs[0] / 1000}–${report.toleranceBands.dnsRefreshMs[1] / 1000} s |`);
  lines.push('');
  lines.push(`实现位置选择：**${report.placement.choice === 'app-code' ? '应用代码控制' : '服务网格控制'}**（app score=${report.placement.app.score.toFixed(3)}，mesh score=${report.placement.mesh.score.toFixed(3)}）。`);
  lines.push('');
  lines.push('## 固定请求段重放');
  lines.push('');
  lines.push(`请求数：${report.traceSize}；同一段请求在旧配置下重放两次，超时次数：${report.determinism.firstTimeoutCount} → ${report.determinism.secondTimeoutCount}；超时 ID 集合一致：${report.determinism.sameSegmentTwice ? '是' : '否'}。`);
  lines.push('');
  lines.push('| 方案 | 超时次数 | 超时 ID 数 | DNS/连接/排队/下游归因 |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const [name, summary] of Object.entries(report.replays)) {
    const counts = Object.entries(summary.dominantCounts).map(([k, v]) => `${k}:${v}`).join(' / ');
    lines.push(`| ${REPLAY_PLANS[name].label} | ${summary.timeoutCount} | ${summary.timeoutIds.length} | ${counts} |`);
  }
  lines.push('');
  lines.push('## 配置发布校验');
  lines.push('');
  const policy = report.timeoutPolicy;
  if (policy) {
    const perDownstream = policy.diagnostics
      .map((row) => `${row.downstream}=${row.timeoutMs}ms(p99=${row.p99}ms)`)
      .join('，');
    lines.push(`- 按下游分别整定（安全系数 ${policy.safetyFactor}）：${perDownstream}`);
  }
  lines.push(`- 生产配置发布到生产：${report.deployChecks.correctProduction === 'production' ? '通过' : '失败'}`);
  lines.push(`- 安全预发配置发布到预发：${report.deployChecks.correctStaging === 'staging' ? '通过' : '失败'}`);
  lines.push(`- 生产配置误推预发被拒绝：${report.deployChecks.wrongTargetRejected ? '是' : '否'}`);
  lines.push(`- 300ms 不安全超时被拒绝：${report.deployChecks.unsafeTimeoutRejected ? '是' : '否'}`);
  lines.push('');
  return lines.join('\n');
}
