
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulateDeployment } from '../src/simulator.mjs';

const base = {
  healthIntervalMs: 100,
  drainMs: 200,                 // 规则：健康检查周期 × 2
  p99Ms: 1000,
  maxConnMs: 1000,
  requestEveryMs: 10,
  requestDurationMs: 30,
  beginAt: 500,
  durationMs: 3000,
};

test('完整优雅停机：502 为零，阶段顺序为 unhealthy -> draining -> dead', () => {
  const r = simulateDeployment({ ...base, strategy: 'graceful' });
  assert.equal(r.total502, 0);
  assert.deepEqual(r.phaseChanges.map((c) => c.phase), ['unhealthy', 'draining', 'dead']);
  // 摘除窗口等满 2× 周期：500 翻不健康，700 才 draining
  assert.equal(r.phaseChanges[1].at, 700);
});

test('naive 立刻退出：在途被掐 + 摘除延迟内 LB 继续转发，502 明显', () => {
  const r = simulateDeployment({ ...base, strategy: 'naive' });
  assert.ok(r.total502 > 0);
  assert.ok(r.cut > 0);                 // 退出瞬间掐断的在途请求
  assert.ok(r.lbRejected > 0);          // LB 下一轮检查前继续转发的请求
});

test('跳过健康检查切换：draining 与 LB 摘除之间的在途转发变 502', () => {
  const r = simulateDeployment({ ...base, strategy: 'noHealth' });
  assert.ok(r.lbRejected > 0);
  assert.ok(r.total502 > simulateDeployment({ ...base, strategy: 'graceful' }).total502);
});

test('摘除窗口短于 2× 周期且落在两个探针点之间会漏检，产生 502；2× 为零', () => {
  // 信号在 550 到来，探针点是 600/700。
  // drainMs=99：进程 649 就 draining、669 死亡，但 LB 700 才摘除，
  //            649-669 的转发无后端可接 -> 502。
  // drainMs=200（=2×周期）：进程 750 才 draining，LB 700 已摘 -> 0。
  const misaligned = { ...base, beginAt: 550 };
  const short = simulateDeployment({ ...misaligned, strategy: 'graceful', drainMs: 99 });
  const full = simulateDeployment({ ...misaligned, strategy: 'graceful', drainMs: 200 });
  assert.ok(short.total502 > 0);
  assert.equal(full.total502, 0);
});

test('同一段发布流程重放两次，502 次数逐分项相同', () => {
  for (const strategy of ['naive', 'noHealth', 'graceful']) {
    const a = simulateDeployment({ ...base, strategy });
    const b = simulateDeployment({ ...base, strategy });
    assert.deepEqual(a, b);
  }
});

test('长连接不阻止排空判定，但按连接时长强制关闭并计数', () => {
  const withLong = {
    ...base,
    longConnections: [{ id: 'sse-1', startMs: 100, durationMs: 99999 }],
  };
  const r = simulateDeployment(withLong);
  assert.equal(r.forced, 1);            // 到达 maxConnMs 被强制关
  assert.ok(r.deadAt >= 100 + base.maxConnMs);
});

test('p99 兜底：慢请求拖到 p99 被强制关闭，而不是无限等', () => {
  const slow = simulateDeployment({
    ...base,
    requestDurationMs: 5000,            // 远超 p99=1000 的慢请求
    requestEveryMs: 100000,             // 只发一个请求（beginAt 前）
    beginAt: 200,
  });
  // 首个请求 t=0 接入，draining 后年龄到 p99 即强制退出
  assert.ok(slow.forced >= 1);
  assert.ok(slow.deadAt <= 200 + base.drainMs + base.p99Ms + 1);
});

test('naive 与 graceful 的差距可量化（本场景下 graceful 清零）', () => {
  const naive = simulateDeployment({ ...base, strategy: 'naive' });
  const graceful = simulateDeployment({ ...base, strategy: 'graceful' });
  assert.equal(graceful.total502, 0);
  assert.ok(naive.total502 >= graceful.total502);
});
