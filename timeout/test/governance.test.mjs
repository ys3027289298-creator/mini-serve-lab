import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  CANONICAL_SCENARIO,
  CONCLUSIONS,
  TOLERANCE_BANDS,
  DOWNSTREAM_SAMPLES,
  EnvironmentConfigError,
  nearestRankPercentile,
  recommendTimeoutMs,
  buildTimeoutPolicy,
  DOWNSTREAM_POLICY_PROFILES,
  derivePoolSize,
  deriveDnsRefreshMs,
  planDnsRefreshes,
  withinTwentyPercent,
  publishTimeoutConfig,
  chooseTimeoutPlacement,
  createScenarioTrace,
  replayRequests,
  REPLAY_PLANS,
  buildReport,
  renderMarkdown,
} from '../src/governance.mjs';

const benchPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bench/governance-report.mjs');

test('三个结论按题面公式算出且都在自身 ±20% 容差带内', () => {
  assert.equal(CONCLUSIONS.timeoutMs, 1600);
  assert.equal(CONCLUSIONS.poolSize, 64);
  assert.equal(CONCLUSIONS.dnsRefreshMs, 45_000);

  assert.deepEqual(TOLERANCE_BANDS.timeoutMs, [1280, 1920]);
  assert.deepEqual(TOLERANCE_BANDS.poolSize, [51, 77]);
  assert.deepEqual(TOLERANCE_BANDS.dnsRefreshMs, [36_000, 54_000]);

  assert.ok(withinTwentyPercent(CONCLUSIONS.timeoutMs, 1600));
  assert.ok(withinTwentyPercent(CONCLUSIONS.poolSize, 64));
  assert.ok(withinTwentyPercent(CONCLUSIONS.dnsRefreshMs, 45_000));
  assert.ok(withinTwentyPercent(1600, 2000)); // 2× 与 2.5× 两个常见系数的结论在两成带边界相容
  assert.equal(withinTwentyPercent(300, 800), false);
});

test('下游 p99 用最近秩法得到 800ms，而不是被均值或最大值代替', () => {
  assert.equal(DOWNSTREAM_SAMPLES.length, 100);
  assert.equal(nearestRankPercentile(DOWNSTREAM_SAMPLES, 0.99), 800);
  assert.equal(nearestRankPercentile(DOWNSTREAM_SAMPLES, 0.5), 423);
  assert.equal(nearestRankPercentile(DOWNSTREAM_SAMPLES, 1), 1400);
});

test('超时阈值 = p99 × 安全系数；默认系数 2 给出 1600ms', () => {
  assert.equal(recommendTimeoutMs({ p99Ms: 800 }), 1600);
  assert.equal(recommendTimeoutMs({ samples: DOWNSTREAM_SAMPLES }), 1600);
  assert.equal(recommendTimeoutMs({ p99Ms: 800, safetyFactor: 2 }), 1600);
  assert.equal(recommendTimeoutMs({ p99Ms: 800, safetyFactor: 2.5 }), 2000);
  assert.equal(recommendTimeoutMs({ p99Ms: 250, safetyFactor: 2 }), 500);
  assert.equal(recommendTimeoutMs({ p99Ms: 1200, safetyFactor: 2.5 }), 3000);
});

test('不同下游必须分别整定，不能共用一个全局超时', () => {
  const fast = recommendTimeoutMs({ p99Ms: 250, safetyFactor: 2 });
  const slow = recommendTimeoutMs({ p99Ms: 1200, safetyFactor: 2 });
  assert.equal(fast, 500);
  assert.equal(slow, 2400);
  assert.ok(slow / fast >= 4);
});

test('buildTimeoutPolicy 为每个下游保存独立阈值，未知下游可给保守默认', () => {
  const policy = buildTimeoutPolicy(DOWNSTREAM_POLICY_PROFILES, { fallbackP99Ms: 800 });
  assert.deepEqual(policy.timeoutsByDownstream, {
    orders: 1600,
    inventory: 500,
    payments: 2400,
  });
  assert.equal(policy.defaultTimeoutMs, 1600);
  assert.ok(policy.timeoutsByDownstream.payments > policy.timeoutsByDownstream.inventory * 4);
  assert.throws(() => buildTimeoutPolicy([]), RangeError);
  assert.throws(() => buildTimeoutPolicy([{ p99Ms: 100 }]), RangeError);
});

test('超时整定非法输入抛 RangeError', () => {
  assert.throws(() => recommendTimeoutMs({ p99Ms: 0 }), RangeError);
  assert.throws(() => recommendTimeoutMs({ p99Ms: -10 }), RangeError);
  assert.throws(() => recommendTimeoutMs({ samples: [] }), RangeError);
  assert.throws(() => recommendTimeoutMs({ p99Ms: 800, safetyFactor: 0.9 }), RangeError);
  assert.throws(() => nearestRankPercentile([1, 2], 0), RangeError);
});

test('池大小 = ceil(峰值并发 / 复用率)，canonical 输入得到 64', () => {
  assert.equal(derivePoolSize({ peakConcurrency: 48, reuseRate: 0.75 }), 64);
  assert.equal(derivePoolSize({ peakConcurrency: 50, reuseRate: 0.8 }), 63);
  assert.equal(derivePoolSize({ peakConcurrency: 1, reuseRate: 1 }), 1);
});

test('池大小非法参数报错，不静默给默认池', () => {
  assert.throws(() => derivePoolSize({ peakConcurrency: 0, reuseRate: 0.8 }), RangeError);
  assert.throws(() => derivePoolSize({ peakConcurrency: 10, reuseRate: 0 }), RangeError);
  assert.throws(() => derivePoolSize({ peakConcurrency: 10, reuseRate: 1.2 }), RangeError);
  assert.throws(() => derivePoolSize({ peakConcurrency: 1.5, reuseRate: 0.8 }), RangeError);
});

test('DNS 刷新周期取 TTL 的 75%，且严格短于 TTL', () => {
  assert.equal(deriveDnsRefreshMs({ ttlMs: 60_000 }), 45_000);
  assert.equal(deriveDnsRefreshMs({ ttlMs: 300_000, ratio: 0.8 }), 240_000);
  assert.ok(deriveDnsRefreshMs({ ttlMs: 60_000 }) < 60_000);
  assert.deepEqual(planDnsRefreshes({ ttlMs: 60_000, refreshMs: 45_000, horizonMs: 120_000 }), [45_000, 90_000]);
});

test('DNS 周期必须短于 TTL，非法比例报错', () => {
  assert.throws(() => deriveDnsRefreshMs({ ttlMs: 60_000, ratio: 1 }), RangeError);
  assert.throws(() => deriveDnsRefreshMs({ ttlMs: 60_000, ratio: 0 }), RangeError);
  assert.throws(() => deriveDnsRefreshMs({ ttlMs: 0 }), RangeError);
  assert.throws(() => planDnsRefreshes({ ttlMs: 60_000, refreshMs: 60_000, horizonMs: 120_000 }), RangeError);
});

test('配置发布校验目标环境：生产配置推预发被拒绝', () => {
  const production = {
    environment: 'production',
    p99ByDownstream: { orders: 800 },
    timeoutsByDownstream: { orders: 2000 },
  };
  assert.equal(publishTimeoutConfig({ config: production, targetEnv: 'production' }).validatedFor, 'production');
  assert.throws(
    () => publishTimeoutConfig({ config: production, targetEnv: 'staging' }),
    (error) => error instanceof EnvironmentConfigError
      && error.details.configEnvironment === 'production'
      && error.details.targetEnv === 'staging',
  );
});

test('环境标对但 300ms 低于 p99 800ms 的配置也被发布校验拦住', () => {
  const badStaging = {
    environment: 'staging',
    p99ByDownstream: { orders: 800 },
    timeoutsByDownstream: { orders: 300 },
  };
  assert.throws(
    () => publishTimeoutConfig({ config: badStaging, targetEnv: 'staging' }),
    /below p99 800ms/,
  );
  const safeStaging = { ...badStaging, timeoutsByDownstream: { orders: 2000 } };
  assert.equal(publishTimeoutConfig({ config: safeStaging, targetEnv: 'staging' }).validatedFor, 'staging');
});

test('配置对象或目标环境非法时抛 EnvironmentConfigError', () => {
  assert.throws(() => publishTimeoutConfig({ config: null, targetEnv: 'staging' }), EnvironmentConfigError);
  assert.throws(() => publishTimeoutConfig({ config: { environment: 'staging' }, targetEnv: '' }), EnvironmentConfigError);
});

test('应用代码 vs 服务网格按成本与范围打分；默认业务语义场景选应用代码', () => {
  const choice = chooseTimeoutPlacement();
  assert.equal(choice.choice, 'app-code');
  assert.ok(choice.app.score < choice.mesh.score);
  assert.equal(choice.app.configCost, 4);
  assert.equal(choice.mesh.effectiveScope, 3);
});

test('权重更看重配置成本时，服务网格可以胜出', () => {
  const choice = chooseTimeoutPlacement({ weights: { configCost: 0.8, scope: 0.2 } });
  assert.equal(choice.choice, 'service-mesh');
  assert.ok(choice.mesh.score < choice.app.score);
});

test('放置方案输入越界报错', () => {
  assert.throws(() => chooseTimeoutPlacement({ app: { configCost: 9, effectiveScope: 5 } }), RangeError);
  assert.throws(() => chooseTimeoutPlacement({ mesh: { configCost: 2 } }), RangeError);
});

test('固定回放段大小、突发结构和两次生成结果完全一致', () => {
  const trace = createScenarioTrace();
  assert.equal(trace.length, 166);
  assert.equal(trace.filter((r) => r.group === 'pool-burst').length, 48);
  assert.equal(trace.filter((r) => r.group === 'dns-expiry-burst').length, 48);
  assert.deepEqual(createScenarioTrace(), trace);
  assert.ok(trace.every((r, i) => i === 0 || trace[i - 1].at <= r.at));
});

test('单请求超时按总耗时判定并归因到最大阶段', () => {
  const requests = [{ id: 'one', sequence: 0, at: 0, downstreamMs: 100, group: 'unit' }];
  const result = replayRequests(requests, {
    timeoutMs: 50,
    poolSize: 1,
    connectMs: 0,
    dnsRefreshMs: null,
    preResolve: true,
  });
  assert.equal(result.timeoutCount, 1);
  assert.equal(result.results[0].dominant, 'downstream');
  assert.equal(result.results[0].elapsedMs, 100);
  assert.equal(result.results[0].overMs, 50);
});

test('池满后第二个请求排队，排队时间进入总耗时并可归因 queue', () => {
  const requests = [
    { id: 'a', sequence: 0, at: 0, downstreamMs: 1000, group: 'queue' },
    { id: 'b', sequence: 1, at: 0, downstreamMs: 1000, group: 'queue' },
  ];
  const plan = { timeoutMs: 1500, poolSize: 1, connectMs: 0, dnsRefreshMs: null, preResolve: true };
  const result = replayRequests(requests, plan);
  assert.equal(result.results[0].allocation, 'create');
  assert.equal(result.results[1].allocation, 'queue-reuse');
  assert.equal(result.results[1].queueMs, 1000);
  assert.equal(result.results[1].elapsedMs, 2000);
  assert.equal(result.results[1].dominant, 'queue');
  assert.deepEqual(result.timeoutIds, ['b']);
});

test('TTL 过期的同刻突发全部承担 DNS 尖峰，后台刷新后 DNS 阶段为 0', () => {
  const requests = Array.from({ length: 3 }, (_, i) => ({
    id: `d${i}`, sequence: i, at: 70_000, downstreamMs: 100, group: 'dns',
  }));
  const stale = replayRequests(requests, {
    timeoutMs: 10_000, poolSize: 8, dnsTtlMs: 60_000,
    dnsRefreshMs: null, preResolve: false, dnsNormalMs: 80, dnsSpikeMs: 1800, connectMs: 0,
  });
  assert.ok(stale.results.every((r) => r.dnsMs === 1800));
  assert.ok(stale.results.every((r) => r.dominant === 'dns'));

  const refreshed = replayRequests(requests, {
    timeoutMs: 10_000, poolSize: 8, dnsTtlMs: 60_000,
    dnsRefreshMs: 45_000, preResolve: true, dnsNormalMs: 80, dnsSpikeMs: 1800, connectMs: 0,
  });
  assert.ok(refreshed.results.every((r) => r.dnsMs === 0));
});

test('同一小段重放两次，超时次数与 ID 集合完全相同', () => {
  const trace = createScenarioTrace();
  const first = replayRequests(trace, REPLAY_PLANS.legacy);
  const second = replayRequests(trace, REPLAY_PLANS.legacy);
  assert.equal(first.timeoutCount, second.timeoutCount);
  assert.deepEqual(first.timeoutIds, second.timeoutIds);
  assert.equal(first.timeoutCount, 55);
});

test('现场四档方案呈现“扩池消排队、DNS 刷新消尖峰、新阈值不误杀”的递进', () => {
  const trace = createScenarioTrace();
  const legacy = replayRequests(trace, REPLAY_PLANS.legacy);
  const poolFixed = replayRequests(trace, REPLAY_PLANS.poolFixed);
  const dnsFixed = replayRequests(trace, REPLAY_PLANS.dnsFixed);
  const governed = replayRequests(trace, REPLAY_PLANS.governed);

  assert.equal(legacy.timeoutCount, 55);
  assert.equal(poolFixed.timeoutCount, 6);
  assert.deepEqual(poolFixed.timeoutIds, ['req-097', 'req-106', 'req-116', 'req-125', 'req-134', 'req-135']);
  assert.deepEqual(poolFixed.dominantCounts, { dns: 6, connect: 0, queue: 0, downstream: 0 });
  assert.equal(dnsFixed.timeoutCount, 0);
  assert.equal(governed.timeoutCount, 0);
  assert.ok(legacy.timeoutCount > poolFixed.timeoutCount);
  assert.ok(poolFixed.timeoutCount > dnsFixed.timeoutCount);
});

test('buildReport 的确定性、发布校验和 Markdown 都可复现', () => {
  const report = buildReport();
  assert.equal(report.determinism.sameSegmentTwice, true);
  assert.equal(report.determinism.firstTimeoutCount, 55);
  assert.equal(report.determinism.secondTimeoutCount, 55);
  assert.deepEqual(report.determinism.firstTimeoutIds, report.determinism.secondTimeoutIds);
  assert.equal(report.deployChecks.wrongTargetRejected, true);
  assert.equal(report.deployChecks.unsafeTimeoutRejected, true);
  assert.match(renderMarkdown(report), /超时阈值 \| 1600 ms/);
  assert.match(renderMarkdown(report), /连接池大小 \| 64/);
  assert.match(renderMarkdown(report), /DNS 刷新周期 \| 45 s/);
  assert.match(renderMarkdown(report), /orders=1600ms\(p99=800ms\)/);
  assert.equal(JSON.stringify(buildReport()), JSON.stringify(buildReport()));
});

test('命令行报告脚本退出码 0 且输出关键结论和通过标记', () => {
  const out = execFileSync(process.execPath, [benchPath], { encoding: 'utf8' });
  assert.match(out, /timeout-governance report 全部断言通过/);
  assert.match(out, /timeout=1600ms pool=64 dnsRefresh=45000ms/);
  assert.match(out, /55 → 55/);
});
