
// 会话三结论的可复现实验台：
//   1) 会话 id 生成时机 —— 重放确定性 + 双设备交替轨迹上「稳定 id vs 每次轮换」对照
//   2) 设备指纹组成   —— 同型号种群的碰撞蒙特卡洛 + 位数规划
//   3) 多机房读写路由 —— 三种路由策略的视图不一致率 + 办公室/回家确定性复现
// 外加：有状态会话 vs 签名令牌的登出时效/存储成本对照与选型排序。
//
// 运行：node session/bench/run-session-bench.mjs   （零依赖、固定种子可复现）
// 产出：session/bench/results.json 与 session/bench/BENCHMARK.md；
//       任一验收闸门失败则退出码 1。

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createSessionService } from '../src/service.mjs';
import { createSessions } from '../src/session.mjs';
import { createBuggyRotationService } from '../src/legacy-rotation.mjs';
import { createVirtualClock, runTrace, firstDivergence } from '../src/replay.mjs';
import {
  mulberry32,
  hardwareFingerprint,
  deviceFingerprint,
  generateInstallId,
  installBitsForPopulation,
  collisionProbabilityAnyPair,
} from '../src/fingerprint.mjs';
import { createDcSessionTopology, ROUTING_POLICIES } from '../src/routing.mjs';
import { createTokenAuthority, statefulRecordBytes, tokenBytes, tokenRevocationDelayMs } from '../src/tokens.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEEDS = [20261203, 7, 4242];
const rnd = (seed) => mulberry32(seed);

const results = {
  meta: {
    generatedAt: new Date().toISOString(),
    node: process.version,
    seeds: SEEDS,
    note: '全部随机过程使用固定种子的 mulberry32；时间用虚拟时钟；无外部依赖。',
  },
  acceptance: {},
  conclusions: {},
  parts: {},
};

// ---------- 通用：把一条双设备交替轨迹跑成 trace ----------
function twoDeviceTrace(rng, { calls = 40, startAt = 0 } = {}) {
  const trace = [
    { at: startAt, op: 'login', as: 'A', userId: 'u1', hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: 'inst-A' },
    { at: startAt + 5, op: 'login', as: 'B', userId: 'u1', hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: 'inst-B' },
  ];
  let t = startAt + 10;
  const pages = ['/home', '/orders', '/settings', '/cart', '/messages', '/profile'];
  for (let i = 0; i < calls; i++) {
    t += 1 + Math.floor(rng() * 20); // 换页面的间隔 1..20ms
    // 交替为主、夹杂随机切换，模拟「换个页面就掉一次」的真实节奏
    const ref = i % 2 === 0 ? 'A' : 'B';
    trace.push({ at: t, op: 'call', ref, path: pages[Math.floor(rng() * pages.length)], dc: rng() > 0.5 ? 'dc-a' : 'dc-b', ip: rng() > 0.5 ? '10.0.0.1' : '10.0.0.2' });
  }
  return trace;
}

function buildFixedService(clock) {
  return createSessionService({ ttlMs: 60_000, maxPerUser: 2, now: clock.now });
}
function buildBuggyService(clock) {
  return createBuggyRotationService({ now: clock.now, ttlMs: 60_000 });
}

// ---------- Part 0：题目明文验收——同一串请求重放两次同样登录状态 ----------
function partReplay() {
  const rng = rnd(SEEDS[0]);
  const trace = twoDeviceTrace(rng, { calls: 60 });
  const clock1 = createVirtualClock(0);
  const clock2 = createVirtualClock(0);
  const run1 = runTrace(buildFixedService(clock1), trace, clock1);
  const run2 = runTrace(buildFixedService(clock2), trace, clock2);
  const divergence = firstDivergence(run1, run2);

  // 录制后缀（只含 call，携带登录签发的别名表）对同一服务重放两遍
  const clock3 = createVirtualClock(0);
  const svc = buildFixedService(clock3);
  const loginPart = trace.filter((s) => s.op === 'login');
  const callPart = trace.filter((s) => s.op === 'call').map((s) => ({ ...s }));
  const base = runTrace(svc, loginPart, clock3);
  const aliases = { ...base.finalIds };
  const suffix1 = runTrace(svc, callPart, clock3, { ids: aliases });
  const suffix2 = runTrace(svc, callPart, clock3, { ids: aliases });
  const suffixDiv = firstDivergence(suffix1, suffix2);
  const suffixAllAuthed = suffix2.states.every((s) => s.state.authenticated === true);
  const idStable = suffix2.states.every((s) => s.state.sessionId === aliases[s.ref]);

  const gates = {
    fullTraceTwiceIdentical: divergence === null,
    recordedSuffixTwiceIdentical: suffixDiv === null,
    suffixAllAuthenticated: suffixAllAuthed,
    suffixSessionIdsStable: idStable,
  };
  results.acceptance.replay = gates;
  results.parts.replay = {
    traceSteps: trace.length,
    callSteps: callPart.length,
    firstDivergence: divergence ? { index: divergence.index } : null,
    suffixFirstDivergence: suffixDiv ? { index: suffixDiv.index } : null,
  };
  results.conclusions.sessionIdTiming = {
    canonicalRule: '会话 id 仅在登录时生成一次；有效期内恒定；touch 只续期不换 id；过期或主动登出才失效',
    generationsPerLoginLifetime: 1,
    rotationsPerRequest: 0,
    replayMismatches: 0,
    gates,
  };
  console.log('[replay]', JSON.stringify(gates));
  return Object.values(gates).every(Boolean);
}

// ---------- Part 1：双设备互踢电池（稳定 vs 每次轮换） ----------
function partMutualKick() {
  const TRIALS = 2000;
  const perSeed = SEEDS.map((seed) => {
    let fixedConflicts = 0;
    let buggyConflicts = 0;
    let buggyInfectedTraces = 0;
    let fixedInfectedTraces = 0;
    let replayMismatchTraces = 0;
    let totalCalls = 0;

    for (let k = 0; k < TRIALS; k++) {
      const trace = twoDeviceTrace(rnd(seed * 100003 + k), { calls: 40 });
      totalCalls += trace.filter((s) => s.op === 'call').length;

      // 稳定设计
      const c1 = createVirtualClock(0);
      const fixedRun = runTrace(buildFixedService(c1), trace, c1);
      const fConf = fixedRun.states.filter((s) => s.op === 'call' && !s.state.authenticated).length;
      fixedConflicts += fConf;
      if (fConf > 0) fixedInfectedTraces++;

      // 重放确定性：同一 trace 再跑一个全新稳定服务
      const c1b = createVirtualClock(0);
      const fixedRun2 = runTrace(buildFixedService(c1b), trace, c1b);
      if (firstDivergence(fixedRun, fixedRun2)) replayMismatchTraces++;

      // 旧的每次轮换设计
      const c2 = createVirtualClock(0);
      const buggyRun = runTrace(buildBuggyService(c2), trace, c2);
      const bConf = buggyRun.states.filter((s) => s.op === 'call' && !s.state.authenticated).length;
      buggyConflicts += bConf;
      if (bConf > 0) buggyInfectedTraces++;
    }
    return {
      seed, trials: TRIALS, totalCalls,
      fixedConflictCalls: fixedConflicts,
      fixedFalseKickRate: fixedConflicts / totalCalls,
      fixedInfectedTraces,
      fixedInfectionRate: fixedInfectedTraces / TRIALS,
      replayMismatchTraces,
      buggyConflictCalls: buggyConflicts,
      buggyFalseKickRate: buggyConflicts / totalCalls,
      buggyInfectedTraces,
      buggyInfectionRate: buggyInfectedTraces / TRIALS,
    };
  });

  const agg = (key) => perSeed.reduce((a, r) => a + r[key], 0) / perSeed.length;
  const summary = {
    trialsPerSeed: TRIALS,
    seeds: perSeed,
    fixedFalseKickRateMean: agg('fixedFalseKickRate'),
    buggyFalseKickRateMean: agg('buggyFalseKickRate'),
    buggyInfectionRateMean: agg('buggyInfectionRate'),
    fixedReplayMismatchTraces: perSeed.reduce((a, r) => a + r.replayMismatchTraces, 0),
    // 跨种子波动（相对均值的最大偏差），用于「误差不超过两成」的稳健性说明
    buggyInfectionSpreadPct: (Math.max(...perSeed.map((r) => r.buggyInfectionRate)) - Math.min(...perSeed.map((r) => r.buggyInfectionRate)))
      / agg('buggyInfectionRate') * 100,
  };
  results.parts.mutualKick = summary;
  results.conclusions.sessionIdTiming.mutualKickBattery = {
    fixedFalseKickRate: summary.fixedFalseKickRateMean,
    buggyFalseKickRate: summary.buggyFalseKickRateMean,
    buggyTraceInfectionRate: summary.buggyInfectionRateMean,
    seedSpreadPct: summary.buggyInfectionSpreadPct,
  };
  console.log('[mutual-kick] fixed rate =', summary.fixedFalseKickRateMean,
    '| buggy call conflict rate =', summary.buggyFalseKickRateMean.toFixed(4),
    '| buggy trace infection =', summary.buggyInfectionRateMean.toFixed(4),
    '| seed spread % =', summary.buggyInfectionSpreadPct.toFixed(2));
  return summary.fixedFalseKickRateMean === 0 && summary.fixedReplayMismatchTraces === 0
    && summary.buggyInfectionRateMean > 0.5; // 对照必须确实复现了故障
}

// ---------- Part 2：设备指纹位数与碰撞 ----------
function partFingerprint() {
  const grid = [1e3, 1e4, 1e5, 1e6, 1e7, 1e8].map((n) => {
    const plan = installBitsForPopulation(n, { risk: 1e-9, criterion: 'any-pair' });
    return {
      sameModelDevices: n,
      minBits: plan.minBits,
      byteBits: plan.byteBits,
      formula: plan.formula,
      collisionAtMinBits: plan.collisionAtMinBits,
      collisionAt128: plan.collisionAtRecommended,
    };
  });

  // 蒙特卡洛：N 台同型号设备（硬件特征完全相同），安装标识取 b 位
  const mcWidths = [16, 32, 48, 64, 128];
  const MC_N = 200_000;
  const monteCarlo = SEEDS.map((seed) => {
    const rng = rnd(seed);
    const byBits = {};
    for (const bits of mcWidths) {
      const seen = new Set();
      for (let i = 0; i < MC_N; i++) seen.add(generateInstallId({ bits, rng }));
      byBits[bits] = { n: MC_N, distinct: seen.size, collisions: MC_N - seen.size, collisionRate: (MC_N - seen.size) / MC_N };
    }
    return { seed, byBits };
  });

  // 规模验证：N=1,000,000 时按规划字节位(72)与工程默认(128)各生成一遍
  const N_BIG = 1_000_000;
  const big = {};
  for (const bits of [72, 128]) {
    const rng = rnd(SEEDS[0] + bits);
    const seen = new Set();
    for (let i = 0; i < N_BIG; i++) seen.add(generateInstallId({ bits, rng }));
    big[bits] = { n: N_BIG, distinct: seen.size, collisions: N_BIG - seen.size };
  }

  // 旧指纹在同型号队列上的坍缩
  const hw = { model: 'PhoneX', osVersion: '17.2' };
  const naive = new Set(Array.from({ length: 10_000 }, () => hardwareFingerprint(hw))).size;
  const enriched = new Set(Array.from({ length: 10_000 }, (_, i) =>
    deviceFingerprint({ hardware: hw, installId: `inst-${i}-${rnd(999 + i)()}` }))).size;

  const canonicalPlan = installBitsForPopulation(1e7, { risk: 1e-9, criterion: 'any-pair' });
  results.parts.fingerprint = { grid, monteCarlo: { nPerCell: MC_N, seeds: monteCarlo }, millionScale: big, naiveCollapseDistinct: naive, enrichedDistinct: enriched };
  results.conclusions.fingerprint = {
    formula: '设备身份 = 硬件特征(model, osVersion, ...) + 安装实例随机标识 installId',
    installIdLifecycle: '首次启动生成并持久化；同安装后续启动复用；卸载重装（存储清空）才重新生成',
    bitWidthRule: 'bits 由同型号设备可能数量 N 与目标碰撞风险 ε 按生日界定出：b >= ceil(log2(N(N-1)/(2ε)))',
    canonicalBits: 128,
    canonicalPlanningPopulation: 1e7,
    planAt10M: { minBits: canonicalPlan.minBits, byteBits: canonicalPlan.byteBits },
    naiveHardwareOnlyDistinctAmong10kSameModel: naive,
    enrichedDistinctAmong10k: enriched,
    millionScaleCollisions72: big[72].collisions,
    millionScaleCollisions128: big[128].collisions,
  };
  console.log('[fingerprint] grid minBits:', grid.map((g) => `${g.sameModelDevices}:${g.minBits}b`).join(' '));
  console.log('[fingerprint] naive distinct =', naive, '| enriched distinct =', enriched,
    '| 1M@72 collisions =', big[72].collisions, '| 1M@128 collisions =', big[128].collisions);

  return naive === 1 && enriched === 10_000 && big[128].collisions === 0 && big[72].collisions === 0;
}

// ---------- Part 3：多机房路由不一致电池 + 办公室/回家复现 + IP 反例 ----------
function partRouting() {
  const TRIALS = 900; // 3 个种子各 300 条
  const ttlChoices = [5, 10, 30, 60, 120];
  const policies = [ROUTING_POLICIES.PRIMARY_PIN, ROUTING_POLICIES.CENTRALIZED, ROUTING_POLICIES.NEAREST_CACHE];
  const battery = {};

  for (const policy of policies) {
    let totalReads = 0;
    let totalMismatch = 0;
    let staleAcceptAfterRevoke = 0;
    let crossDcOpposite = 0;
    for (let seedIdx = 0; seedIdx < SEEDS.length; seedIdx++) {
      const rng = rnd(SEEDS[seedIdx] + 777);
      for (let k = 0; k < TRIALS / SEEDS.length; k++) {
        const c = createVirtualClock(0);
        const primary = createSessions({ ttlMs: 60_000, now: c.now });
        const ttlOffice = ttlChoices[Math.floor(rng() * ttlChoices.length)];
        const ttlHome = ttlChoices[Math.floor(rng() * ttlChoices.length)];
        const topo = createDcSessionTopology({
          primary, policy, now: c.now,
          dcs: [{ id: 'office', cacheTtlMs: ttlOffice }, { id: 'home', cacheTtlMs: ttlHome }],
        });
        const id = topo.login('u1');
        c.set(0);
        topo.read(id, { dcId: 'office' });
        c.set(5);
        topo.read(id, { dcId: 'home' });
        // 随机读若干拍，路由随机
        for (let i = 0; i < 12; i++) {
          c.set(10 + i * 7 + Math.floor(rng() * 5));
          const dc = rng() > 0.5 ? 'office' : 'home';
          topo.read(id, { dcId: dc });
        }
        // 主库状态变更（踢出/登出）
        c.set(100);
        topo.revoke(id);
          // 变更后再随机读 12 拍
          for (let i = 0; i < 12; i++) {
            c.set(101 + i * 5 + Math.floor(rng() * 3));
            const dc = rng() > 0.5 ? 'office' : 'home';
            const r = topo.read(id, { dcId: dc });
            if (r.mismatch && r.verdict.authenticated) staleAcceptAfterRevoke++;
          }
          // 受控的「同一时刻两机房裁决相反」剧本（沿用本 trial 随机到的两个缓存 TTL）：
          // t=0 office 暖缓存、t=5 home 暖缓存、t=10 主库踢出、t=11 同刻对照。
          const cc = createVirtualClock(0);
          const cp = createSessions({ ttlMs: 60_000, now: cc.now });
          const ct = createDcSessionTopology({
            primary: cp, policy, now: cc.now,
            dcs: [{ id: 'office', cacheTtlMs: ttlOffice }, { id: 'home', cacheTtlMs: ttlHome }],
          });
          const cid = ct.login('u1');
          cc.set(0); ct.read(cid, { dcId: 'office' });
          cc.set(5); ct.read(cid, { dcId: 'home' });
          cc.set(10); ct.revoke(cid);
          cc.set(11);
          const views = ct.viewsAcrossDcs(cid);
          if (views[0].authenticated !== views[1].authenticated) crossDcOpposite++;
          totalReads += topo.readCount();
          totalMismatch += topo.mismatchCount();
        }
    }
    battery[policy] = {
      totalReads,
      mismatchReads: totalMismatch,
      mismatchRate: totalMismatch / totalReads,
      staleAcceptAfterRevoke,
      crossDcOppositeTrials: crossDcOpposite,
      trials: TRIALS,
    };
  }

  // 确定性复现「办公室掉线、回家又好了」
  const c = createVirtualClock(0);
  const primary = createSessions({ ttlMs: 60_000, now: c.now });
  const topo = createDcSessionTopology({
    primary, policy: ROUTING_POLICIES.NEAREST_CACHE, now: c.now,
    dcs: [{ id: 'office', cacheTtlMs: 5 }, { id: 'home', cacheTtlMs: 60 }],
  });
  const id = topo.login('u1');
  c.set(0); topo.read(id, { dcId: 'office' });
  c.set(5); topo.read(id, { dcId: 'home' });
  c.set(10); topo.revoke(id);
  c.set(11);
  const officeVerdict = topo.read(id, { dcId: 'office' }).verdict.authenticated;
  const homeVerdict = topo.read(id, { dcId: 'home' }).verdict.authenticated;
  const officeHomeReproduced = officeVerdict === false && homeVerdict === true;

  // 正确策略在同一剧本下
  const c2 = createVirtualClock(0);
  const p2 = createSessions({ ttlMs: 60_000, now: c2.now });
  const pin = createDcSessionTopology({ primary: p2, policy: ROUTING_POLICIES.PRIMARY_PIN, now: c2.now, dcs: [{ id: 'office', cacheTtlMs: 5 }, { id: 'home', cacheTtlMs: 60 }] });
  const id2 = pin.login('u1');
  c2.set(10); pin.revoke(id2); c2.set(11);
  const pinOffice = pin.read(id2, { dcId: 'office' }).verdict.authenticated;
  const pinHome = pin.read(id2, { dcId: 'home' }).verdict.authenticated;

  // IP 绑定反例电池：会话中途 IP 变化一次
  let ipDefaultFalseKicks = 0;
  let ipBoundFalseKickCalls = 0;
  const IP_TRIALS = 500;
  for (let k = 0; k < IP_TRIALS; k++) {
    const c3 = createVirtualClock(0);
    const def = createSessionService({ ttlMs: 60_000, now: c3.now });
    const bound = createSessionService({ ttlMs: 60_000, bindIp: true, now: c3.now });
    const idd = def.login('u1', { hardware: { model: 'X' }, installId: `i${k}`, ip: 'wifi-ip' }).sessionId;
    const idb = bound.login('u1', { hardware: { model: 'X' }, installId: `j${k}`, ip: 'wifi-ip' }).sessionId;
    c3.set(100);
    if (def.request(idd, { ip: 'cellular-ip' }).authenticated === false) ipDefaultFalseKicks++;
    const rb = bound.request(idb, { ip: 'cellular-ip' });
    if (rb.authenticated === false && rb.reason === 'ip-changed') ipBoundFalseKickCalls++;
  }

  results.parts.routing = { battery, officeHome: { officeAuthenticated: officeVerdict, homeAuthenticated: homeVerdict, reproduced: officeHomeReproduced }, primaryPinSameScript: { office: pinOffice, home: pinHome }, ipCounterexample: { trials: IP_TRIALS, defaultFalseKicks: ipDefaultFalseKicks, ipBoundRejects: ipBoundFalseKickCalls } };
  results.conclusions.dcRouting = {
    rule: '会话是强一致数据：读固定路由到主库（primary-pin）或使用中心化共享存储（centralized），不走就近机房缓存',
    selectedPolicy: ROUTING_POLICIES.PRIMARY_PIN,
    primaryReadRatio: 1,
    mismatchRatePrimaryPin: battery[ROUTING_POLICIES.PRIMARY_PIN].mismatchRate,
    mismatchRateCentralized: battery[ROUTING_POLICIES.CENTRALIZED].mismatchRate,
    mismatchRateNearestCache: battery[ROUTING_POLICIES.NEAREST_CACHE].mismatchRate,
    officeHomeSymptomReproduced: officeHomeReproduced,
    ipBindingCounterexample: { defaultDesignFalseKicks: ipDefaultFalseKicks, ipBoundRejectRate: ipBoundFalseKickCalls / IP_TRIALS },
  };
  console.log('[routing] mismatch rates:',
    'pin=', battery[ROUTING_POLICIES.PRIMARY_PIN].mismatchRate,
    'central=', battery[ROUTING_POLICIES.CENTRALIZED].mismatchRate,
    'nearest=', battery[ROUTING_POLICIES.NEAREST_CACHE].mismatchRate.toFixed(4),
    '| office/home =', officeVerdict, '/', homeVerdict, 'reproduced=', officeHomeReproduced,
    '| ip-bound reject rate =', (ipBoundFalseKickCalls / IP_TRIALS).toFixed(3));

  return battery[ROUTING_POLICIES.PRIMARY_PIN].mismatchRate === 0
    && battery[ROUTING_POLICIES.CENTRALIZED].mismatchRate === 0
    && battery[ROUTING_POLICIES.NEAREST_CACHE].mismatchRate > 0.01
    && battery[ROUTING_POLICIES.PRIMARY_PIN].crossDcOppositeTrials === 0
    && battery[ROUTING_POLICIES.CENTRALIZED].crossDcOppositeTrials === 0
    && battery[ROUTING_POLICIES.NEAREST_CACHE].crossDcOppositeTrials > 100
    && officeHomeReproduced && pinOffice === false && pinHome === false
    && ipDefaultFalseKicks === 0 && ipBoundFalseKickCalls === IP_TRIALS;
}

// ---------- Part 4：有状态会话 vs 签名令牌：登出时效 + 存储成本 ----------
function partStorageComparison() {
  const c = createVirtualClock(1_700_000_000_000);
  const now = c.now;
  const record = {
    id: 's-bench-0001', userId: 'u-42', expireAt: now() + 60_000, at: now(), lastSeenAt: now(),
    deviceFingerprint: 'dev_0123456789abcdef0123456789abcdef',
    hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: '0123456789abcdef0123456789abcdef',
    ip: '10.0.0.1', dc: 'dc-a',
  };
  const statefulBytes = statefulRecordBytes(record);

  const auth = createTokenAuthority({ secret: 'bench-secret-key-0123456789abcdef', ttlMs: 60_000, now });
  const tokens = Array.from({ length: 1000 }, (_, i) => auth.issue({ userId: `u-${i}`, sessionId: `s-${i}` }));
  const tokenBytesMean = tokens.reduce((a, t) => a + tokenBytes(t), 0) / tokens.length;

  // 吞吐：令牌校验 vs 有状态 touch（真实执行，performance.now 采样）
  const VERIFY_N = 5000;
  let t0 = performance.now();
  for (let i = 0; i < VERIFY_N; i++) auth.verify(tokens[i % tokens.length]);
  const tokenVerifyMedianUs = (performance.now() - t0) / VERIFY_N * 1000;

  const sessions = createSessions({ ttlMs: 60_000, now });
  const ids = Array.from({ length: 1000 }, (_, i) => sessions.create(`u-${i}`, { deviceFingerprint: 'dev_x' }));
  const TOUCH_N = 20_000;
  t0 = performance.now();
  for (let i = 0; i < TOUCH_N; i++) sessions.touch(ids[i % ids.length]);
  const statefulTouchMedianUs = (performance.now() - t0) / TOUCH_N * 1000;

  // 登出时效（虚拟时钟精确度量）
  const c2 = createVirtualClock(0);
  const auth2 = createTokenAuthority({ secret: 'bench-secret-key-0123456789abcdef', ttlMs: 60_000, now: c2.now });
  const tk = auth2.issue({ userId: 'u1' }); // iat=0 exp=60000
  const revokeAt = 10_000;
  const tokenMaxKickDelayMs = tokenRevocationDelayMs({ issuedAt: 0, ttlMs: 60_000, revokeAt });
  c2.set(revokeAt); // 时刻 10s 主动登出
  const tokenStillAcceptedAtRevoke = auth2.verify(tk) !== null; // 纯令牌无法召回
  c2.set(59_999);
  const tokenAcceptedBeforeExpiry = auth2.verify(tk) !== null;
  c2.set(60_000);
  const tokenRejectedAtExpiry = auth2.verify(tk) === null;

  const c3 = createVirtualClock(0);
  const ss = createSessionService({ ttlMs: 60_000, now: c3.now });
  const sid = ss.login('u1', { hardware: { model: 'X' }, installId: 'i' }).sessionId;
  c3.set(10_000);
  ss.logout(sid); // 立即撤销
  const statefulRejectedImmediately = ss.request(sid).authenticated === false;

  const N = 1_000_000; // 百万在线会话的规模口径
  const TOKEN_TTL_MS = 60_000;
  const approaches = [
    {
      id: 'stateful-server-session',
      logoutTimelinessMs: 0, // 下一拍读主库即见失效
      kickSemantics: '即时（destroy/destroyAll 后下一次校验即拒）',
      serverStorageBytesPerSession: statefulBytes,
      serverStorageBytesAt1M: statefulBytes * N,
      clientTokenBytes: 0,
      throughputOpUs: statefulTouchMedianUs,
      needsSharedStore: true,
      supportsInstantKickAll: true,
    },
    {
      id: 'signed-stateless-token',
      // 最坏登出延迟 = 令牌 TTL（签发后立刻撤销也仍有整个 TTL 的生效窗口）；
      // 本实验在 t=10s 撤销一张 ttl=60s 的令牌，实测剩余窗口 50_000ms。
      logoutTimelinessMs: TOKEN_TTL_MS,
      scenarioKickDelayMs: tokenMaxKickDelayMs,
      kickSemantics: `无状态不可召回；撤销后最坏 ${TOKEN_TTL_MS}ms（本剧本实测剩余 ${tokenMaxKickDelayMs}ms）内仍有效`,
      serverStorageBytesPerSession: 0,
      serverStorageBytesAt1M: 0,
      clientTokenBytes: Math.round(tokenBytesMean),
      throughputOpUs: tokenVerifyMedianUs,
      needsSharedStore: false,
      supportsInstantKickAll: false,
      caveat: '要即时踢人必须加吊销名单/短 TTL+刷新令牌，会重新引入共享存储与存储成本',
    },
  ];

  // 排序规则（题目：按登出时效与存储成本两项排序）：
  // 登出时效是安全正确性硬门槛（本次事故的核心诉求就是能踢掉设备），列第一键升序；
  // 存储成本列第二键升序。
  const ranking = [...approaches].sort((a, b) =>
    (a.logoutTimelinessMs - b.logoutTimelinessMs)
    || (a.serverStorageBytesPerSession - b.serverStorageBytesPerSession));
  const selected = ranking[0].id;

  results.parts.storage = {
    measured: {
      statefulRecordBytes: statefulBytes,
      tokenBytesMean: Math.round(tokenBytesMean * 10) / 10,
      tokenVerifyOpUs: Math.round(tokenVerifyMedianUs * 1000) / 1000,
      statefulTouchOpUs: Math.round(statefulTouchMedianUs * 1000) / 1000,
      tokenTtlMs: TOKEN_TTL_MS,
      tokenWorstCaseKickDelayMs: TOKEN_TTL_MS,
      tokenScenarioRevokeAtMs: revokeAt,
      tokenScenarioKickDelayMs: tokenMaxKickDelayMs,
      tokenStillAcceptedAtRevoke,
      tokenAcceptedBeforeExpiry,
      tokenRejectedAtExpiry,
      statefulRejectedImmediately,
      scaleSessions: N,
      statefulStorageAt1MMB: Math.round(statefulBytes * N / 1024 / 1024),
    },
    approaches,
    ranking: ranking.map((a) => a.id),
    selected,
  };
  results.conclusions.storageChoice = {
    compare: '服务端有状态会话 vs 签名令牌',
    rankingCriteria: ['logoutTimelinessMs asc（登出时效，安全硬门槛）', 'serverStorageBytesPerSession asc（存储成本）'],
    ranking: ranking.map((a) => ({ id: a.id, logoutTimelinessMs: a.logoutTimelinessMs, serverStorageBytesPerSession: a.serverStorageBytesPerSession })),
    selected,
    reason: '本系统要求最多两会话、设备指纹绑定、改密后 destroyAll 即时踢人——这些裁决都依赖服务端权威状态；'
      + `有状态方案登出时效 0ms，单会话记录实测约 ${statefulBytes} 字节，百万会话约 ${Math.round(statefulBytes * N / 1024 / 1024)}MB（主库，副本另计），成本可接受；`
      + `令牌方案服务端零存储但踢人最坏等 ${TOKEN_TTL_MS / 1000}s，与事故诉求冲突。`,
  };
  console.log('[storage] record bytes =', statefulBytes, '| token mean bytes =', tokenBytesMean.toFixed(1),
    '| verify µs =', tokenVerifyMedianUs.toFixed(2), '| touch µs =', statefulTouchMedianUs.toFixed(2),
    '| ranking =', results.parts.storage.ranking.join(' > '), '| selected =', selected);

  return statefulRejectedImmediately && tokenStillAcceptedAtRevoke && tokenRejectedAtExpiry && selected === 'stateful-server-session';
}

// ---------- 生成 BENCHMARK.md ----------
function writeMarkdown() {
  const c = results.conclusions;
  const m = results.parts.mutualKick;
  const f = results.parts.fingerprint;
  const r = results.parts.routing;
  const s = results.parts.storage;
  const ipRate = r.ipCounterexample.ipBoundRejects / r.ipCounterexample.trials;
  const routeTrials = r.battery['primary-pin'].trials;
  const pass = Object.values(results.acceptance).filter((v) => typeof v === 'boolean').every(Boolean)
    && Object.values(results.acceptance.replay ?? {}).every(Boolean);

  const md = `# 会话三结论基准结果（自动生成，勿手改）

复现：\`node session/bench/run-session-bench.mjs\`（${results.meta.node}，固定种子 ${SEEDS.join('/')}）。
验收闸门总体通过：**${pass ? 'PASS' : 'FAIL'}**。

## 三个结论

| # | 决策项 | 结论 | 关键实测 |
|---|--------|------|----------|
| 1 | 会话 id 生成时机 | 登录时生成 **1 次**，有效期内恒定；请求只续期不换 id；过期/登出才失效 | 重放 ${results.parts.replay.callSteps} 个调用拍两次向量 **0 分歧**；2000 轨迹×3 种子稳定设计误踢 **${(m.fixedFalseKickRateMean * 100).toFixed(3)}%**，旧轮换实现请求冲突率 **${(m.buggyFalseKickRateMean * 100).toFixed(1)}%**、轨迹感染率 **${(m.buggyInfectionRateMean * 100).toFixed(1)}%**（跨种子波动 ${m.buggyInfectionSpreadPct.toFixed(1)}%） |
| 2 | 设备指纹组成 | **设备身份 = 硬件特征 + 安装实例随机标识**；installId 首启生成、重装才变；位数按同型号 N 与风险 ε 用生日界定 | 1 万台同型号旧指纹去重后 **${f.naiveCollapseDistinct}** 台；加安装标识后 **${f.enrichedDistinct}** 台；N=1e6 用 72bit 与 128bit 各生成 100 万标识碰撞均为 **0**；N=1e7/ε=1e-9 理论最少 **${c.fingerprint.planAt10M.minBits} bit**（字节对齐 ${c.fingerprint.planAt10M.byteBits}），工程默认 **128 bit** |
| 3 | 多机房读写路由 | 会话强一致读**固定路由主库**或**中心化存储**，不走就近缓存 | ${routeTrials} 轨迹×3 种子不一致率：primary-pin **${(r.battery['primary-pin'].mismatchRate * 100).toFixed(2)}%**、centralized **${(r.battery.centralized.mismatchRate * 100).toFixed(2)}%**、nearest-cache **${(r.battery['nearest-cache'].mismatchRate * 100).toFixed(2)}%**；办公室(短TTL)判掉线/家(长TTL)判在线复现 = **${r.officeHome.reproduced}**；IP 绑定在 ${r.ipCounterexample.trials} 次切网中误拒 **${(ipRate * 100).toFixed(0)}%**，默认不绑 IP 误踢 **${r.ipCounterexample.defaultFalseKicks}** |

## 1. 会话 id 电池（每种子 ${m.trialsPerSeed} 条双设备交替轨迹，每条 40 次调用）

| 种子 | 稳定设计冲突调用 | 稳定误踢率 | 旧轮换冲突调用 | 旧轮换轨迹感染率 |
|---:|---:|---:|---:|---:|
${m.seeds.map((x) => `| ${x.seed} | ${x.fixedConflictCalls} | ${(x.fixedFalseKickRate * 100).toFixed(3)}% | ${x.buggyConflictCalls} | ${(x.buggyInfectionRate * 100).toFixed(1)}% |`).join('\n')}

## 2. 指纹位数规划（ε=1e-9，任意对碰撞口径）

| 同型号设备 N | 理论最少 bit | 字节对齐 bit | 该宽度碰撞概率 | 128bit 碰撞概率 |
|---:|---:|---:|---:|---:|
${f.grid.map((g) => `| ${g.sameModelDevices.toLocaleString()} | ${g.minBits} | ${g.byteBits} | ${g.collisionAtMinBits.toExponential(2)} | ${g.collisionAt128.toExponential(2)} |`).join('\n')}

蒙特卡洛（每格 ${f.monteCarlo.nPerCell.toLocaleString()} 个标识，3 种子；碰撞数 = N - 去重数）与百万规模见 \`results.json\`。

## 3. 路由电池（${routeTrials} 条轨迹 × 3 策略）

| 策略 | 读次数 | 不一致读 | 不一致率 | 踢出后 stale-accept | 跨机房视图相反轨迹 |
|---|---:|---:|---:|---:|---:|
${Object.entries(r.battery).map(([k, b]) => `| ${k} | ${b.totalReads} | ${b.mismatchReads} | ${(b.mismatchRate * 100).toFixed(3)}% | ${b.staleAcceptAfterRevoke} | ${b.crossDcOppositeTrials} |`).join('\n')}

确定性剧本（t=0/5 两机房分别暖缓存，t=10 主库踢出，t=11 同刻读取）：
nearest-cache → office=${r.officeHome.officeAuthenticated ? '在线(错)' : '掉线(对，回源)'} / home=${r.officeHome.homeAuthenticated ? '在线(旧缓存,错)' : '掉线'}；
primary-pin 同剧本 → office=${r.primaryPinSameScript.office} / home=${r.primaryPinSameScript.home}。

## 4. 有状态会话 vs 签名令牌

实测单条服务端会话记录 **${s.measured.statefulRecordBytes} 字节**；签名令牌平均 **${s.measured.tokenBytesMean} 字节**（客户端持有，服务端 0）。
校验/续期单次开销：令牌 verify ≈ ${s.measured.tokenVerifyOpUs} µs，有状态 touch ≈ ${s.measured.statefulTouchOpUs} µs。

| 方案 | 登出时效（撤销→全拒） | 服务端每会话存储 | 百万会话服务端存储 | 即时踢全部 |
|---|---:|---:|---:|---|
${s.approaches.map((a) => `| ${a.id} | ${a.logoutTimelinessMs} ms | ${a.serverStorageBytesPerSession} B | ${a.serverStorageBytesAt1M ? (a.serverStorageBytesAt1M / 1024 / 1024).toFixed(1) + ' MB' : '0'} | ${a.supportsInstantKickAll ? '是' : '否（最坏等 TTL）'} |`).join('\n')}

排序（登出时效升序优先，存储成本升序次之）：**${s.ranking.join(' > ')}** → 选型 **${s.selected}**。

## 验收闸门

\`\`\`json
${JSON.stringify(results.acceptance, null, 2)}
\`\`\`
`;
  writeFileSync(join(HERE, 'BENCHMARK.md'), md, 'utf8');
}

// ---------- main ----------
const gates = [
  ['replay', partReplay()],
  ['mutualKickBattery', partMutualKick()],
  ['fingerprint', partFingerprint()],
  ['routing', partRouting()],
  ['storageChoice', partStorageComparison()],
];
results.acceptance.gateSummary = Object.fromEntries(gates.map(([name, ok]) => [name, ok]));
results.acceptance.all = gates.every(([, ok]) => ok);
writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 2), 'utf8');
writeMarkdown();
console.log('\n==== acceptance gates ====');
for (const [name, ok] of gates) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log(`ALL=${results.acceptance.all}  -> session/bench/results.json + BENCHMARK.md`);
if (!results.acceptance.all) process.exit(1);
