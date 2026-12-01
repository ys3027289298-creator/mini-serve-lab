
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  apportion,
  splitGlobal,
  startupQuota,
  reconcileQuotas,
  ema,
  tunePeriodForChurn,
  createQuotaCoordinator,
  createQuotaGuard,
  createStartupGuard,
  REMAINDER_TOLERANCE,
} from '../src/quota.mjs';

function clock() {
  let t = 0;
  return { now: () => t, tick: (ms) => { t += ms; } };
}

function sumQuotas(q) {
  return Object.values(q).reduce((a, b) => a + b, 0);
}

function maxRelError(rows) {
  return Math.max(...rows.map((r) => r.relError));
}

// ---------- 事故场景：全局 16000，8 实例整除 / 7 实例有零头 ----------

test('8 实例：16000/8 整除，每实例 2000，合计严格等于全局', () => {
  const ids = Array.from({ length: 8 }, (_, i) => `inst-${i}`);
  const plan = splitGlobal(16000, ids);
  assert.equal(plan.quotas['inst-0'], 2000);
  for (const id of ids) assert.equal(plan.quotas[id], 2000);
  assert.equal(sumQuotas(plan.quotas), 16000);
  assert.equal(plan.remainder, 0);
});

test('7 实例：16000/7=2285.7，最大余数法给出 5 个 2286、2 个 2285，合计 16000', () => {
  const ids = Array.from({ length: 7 }, (_, i) => `inst-${i}`);
  const plan = splitGlobal(16000, ids);
  // 零头 r = 5：小数并列时按 id 字典序，前 5 个实例拿到 +1
  for (let i = 0; i < 5; i++) assert.equal(plan.quotas[`inst-${i}`], 2286);
  for (let i = 5; i < 7; i++) assert.equal(plan.quotas[`inst-${i}`], 2285);
  assert.equal(sumQuotas(plan.quotas), 16000);
  assert.equal(plan.remainder, 5);
  // 最紧的实例（floor 档）相对理想份额误差 = 5/16000 = 0.03125%，远小于两成
  assert.ok(maxRelError(plan.rows) < 0.001);
  assert.ok(maxRelError(plan.rows) <= REMAINDER_TOLERANCE);
});

test('对照三种错误零头处理：超全局、总量缺口、扣在编号最小实例导致跌破地板', () => {
  const G = 16000;
  const n = 7;
  const exact = G / n; // 2285.714...
  const ceilAll = Math.ceil(exact); // 2286
  const floorAll = Math.floor(exact); // 2285
  assert.equal(n * ceilAll, 16002); // 全员向上取整：超全局 2
  assert.equal(n * floorAll, 15995); // 全员向下取整：缺 5

  // 「全员向上再把超出的 2 扣在编号最小实例」：inst-0 = 2284，低于 floor 档 2285
  const punishedMin = ceilAll - (n * ceilAll - G);
  assert.equal(punishedMin, 2284);
  assert.ok(punishedMin < floorAll, '被扣减的实例比向下取整还紧，容易误限');

  // 本模块的方案：任何人不低于 floor(G/n)，且总和恰好 G
  const plan = splitGlobal(G, Array.from({ length: n }, (_, i) => `inst-${i}`));
  for (const row of plan.rows) assert.ok(row.quota >= floorAll);
  assert.equal(sumQuotas(plan.quotas), G);
});

test('分配与成员数组顺序无关：打乱顺序得到同一份按 id 的额度', () => {
  const ids = ['inst-0', 'inst-1', 'inst-2', 'inst-3', 'inst-4', 'inst-5', 'inst-6'];
  const a = splitGlobal(16000, ids);
  const shuffled = ['inst-6', 'inst-0', 'inst-3', 'inst-1', 'inst-5', 'inst-2', 'inst-4'];
  const b = splitGlobal(16000, shuffled);
  assert.deepEqual(b.quotas, a.quotas);
  assert.deepEqual(Object.keys(b.quotas).sort(), ids.sort());
});

test('同一份输入重算两次给出同样的额度（纯函数确定性）', () => {
  const args = { globalLimit: 16000, instanceIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] };
  const p1 = splitGlobal(args.globalLimit, args.instanceIds);
  const p2 = splitGlobal(args.globalLimit, args.instanceIds);
  assert.deepEqual(p2.quotas, p1.quotas);
  assert.equal(JSON.stringify(p2.quotas), JSON.stringify(p1.quotas));

  const snapshot = {
    globalLimit: 8000,
    members: ['slow', 'b1', 'b2', 'b3'],
    reports: { slow: { used: 200, rejected: 0 }, b1: { used: 2000, rejected: 300 }, b2: { used: 2000, rejected: 300 }, b3: { used: 2000, rejected: 300 } },
  };
  const r1 = reconcileQuotas(snapshot);
  const r2 = reconcileQuotas(snapshot);
  assert.deepEqual(r2.quotas, r1.quotas);
});

// ---------- 两成误差的性质扫掠 ----------

test('G >= 5n 的整个区间，零头相对误差不超过 20% 且总和恒等于 G', () => {
  const Gs = [5, 10, 20, 50, 100, 500, 1000, 16000, 50000];
  let cases = 0;
  for (const G of Gs) {
    for (let n = 1; n <= 64; n++) {
      if (G < 5 * n) continue; // 份额小于 5 时整数取整本身可能超过两成，属细粒度单位问题
      const ids = Array.from({ length: n }, (_, i) => `n${i}`);
      const plan = splitGlobal(G, ids);
      assert.equal(sumQuotas(plan.quotas), G, `sum!=G at G=${G} n=${n}`);
      const floorShare = Math.floor(G / n);
      for (const row of plan.rows) {
        assert.ok(row.quota >= floorShare, `quota below floor at G=${G} n=${n}`);
        assert.ok(row.relError <= REMAINDER_TOLERANCE + 1e-9,
          `relError ${row.relError} > 0.2 at G=${G} n=${n} id=${row.id}`);
      }
      cases++;
    }
  }
  assert.ok(cases > 200, `sweep should cover many cases, got ${cases}`);
});

test('apportion 通用加权分摊：整数权重精确份额无零头', () => {
  const plan = apportion(100, [{ id: 'a', weight: 1 }, { id: 'b', weight: 3 }]);
  assert.deepEqual(plan.quotas, { a: 25, b: 75 });
  assert.equal(sumQuotas(plan.quotas), 100);
});

test('apportion 加权零头按小数部分补发，并列按 id 决胜且总和不变', () => {
  // total=10, weights [1,1,1] => exact 3.333，base 3+3+3=9，extra=1 -> 并列按 id 字典序，'a' 拿到 +1
  const plan = apportion(10, [{ id: 'c', weight: 1 }, { id: 'a', weight: 1 }, { id: 'b', weight: 1 }]);
  assert.deepEqual(plan.quotas, { c: 3, a: 4, b: 3 }); // deepEqual 不看对象键顺序；额度按 id 确定
  assert.equal(sumQuotas(plan.quotas), 10);
});

// ---------- 用量微调与慢节点反例 ----------

test('无用量上报时微调结果等于均分（中性权重）', () => {
  const plan = reconcileQuotas({ globalLimit: 100, members: ['a', 'b', 'c', 'd'], reports: {} });
  assert.deepEqual(plan.quotas, { a: 25, b: 25, c: 25, d: 25 });
});

test('β=0 且需求 1:3 时余量按需求精确分配', () => {
  const plan = reconcileQuotas({
    globalLimit: 100, members: ['a', 'b'], floorRatio: 0,
    reports: { a: 1, b: 3 },
  });
  assert.deepEqual(plan.quotas, { a: 25, b: 75 });
});

test('慢节点场景：低用量实例保住 β 地板，余量流向忙实例，总和仍为 G', () => {
  const plan = reconcileQuotas({
    globalLimit: 8000,
    members: ['slow', 'b1', 'b2', 'b3'],
    floorRatio: 0.5,
    reports: {
      slow: { used: 200, rejected: 0 },   // 高负载慢节点：处理得少、用不完均分
      b1: { used: 2000, rejected: 300 },  // 忙实例：打满旧额度还有拒绝
      b2: { used: 2000, rejected: 300 },
      b3: { used: 2000, rejected: 300 },
    },
  });
  assert.deepEqual(plan.quotas, { slow: 1112, b1: 2296, b2: 2296, b3: 2296 });
  assert.equal(sumQuotas(plan.quotas), 8000);
  // 慢节点额度远大于其实际用量，不会被误限；忙实例额度高于旧均分 2000
  assert.ok(plan.quotas.slow > 200);
  for (const id of ['b1', 'b2', 'b3']) assert.ok(plan.quotas[id] > 2000);
  // 地板不变量
  assert.ok(plan.rows.every((r) => r.quota >= plan.floorEach));
});

test('默认 β=0.5 下零用量实例也保留一半均分，不会被饿死', () => {
  const plan = reconcileQuotas({
    globalLimit: 100, members: ['idle', 'busy'],
    reports: { idle: 0, busy: 100 },
  });
  assert.deepEqual(plan.quotas, { idle: 25, busy: 75 }); // floorEach=25
  assert.equal(sumQuotas(plan.quotas), 100);
});

test('全部上报为 0 时余量回退均分而不是抛错', () => {
  const plan = reconcileQuotas({
    globalLimit: 100, members: ['a', 'b'], floorRatio: 0,
    reports: { a: 0, b: 0 },
  });
  assert.deepEqual(plan.quotas, { a: 50, b: 50 });
});

test('随机用量快照下不变量成立且重算/乱序结果一致（种子伪随机）', () => {
  let seed = 20261202;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let iter = 0; iter < 150; iter++) {
    const G = 1 + Math.floor(rand() * 2000);
    const n = 1 + Math.floor(rand() * 12);
    const ids = Array.from({ length: n }, (_, i) => `n${i}`);
    const reports = Object.fromEntries(ids.map((id) => [id, rand() * 1000]));
    const plan = reconcileQuotas({ globalLimit: G, members: ids, reports });
    assert.equal(sumQuotas(plan.quotas), G);
    for (const id of ids) {
      assert.ok(Number.isInteger(plan.quotas[id]) && plan.quotas[id] >= 0);
    }
    // 逆序成员 + 逆序 reports 键，结果按 id 仍然相同
    const reversedReports = Object.fromEntries([...ids].reverse().map((id) => [id, reports[id]]));
    const again = reconcileQuotas({ globalLimit: G, members: [...ids].reverse(), reports: reversedReports });
    assert.deepEqual(again.quotas, plan.quotas);
  }
});

// ---------- 扩缩容周期策略 ----------

test('tunePeriodForChurn：无变更用最大周期，变更越频繁周期越短，且夹在上下界', () => {
  assert.equal(tunePeriodForChurn({ changesPerMin: 0 }), 60_000);
  assert.equal(tunePeriodForChurn({ changesPerMin: 1 }), 30_000);
  assert.equal(tunePeriodForChurn({ changesPerMin: 4 }), 12_000);
  assert.equal(tunePeriodForChurn({ changesPerMin: 100 }), 5_000); // 触下限
  assert.equal(tunePeriodForChurn({ changesPerMin: 0, minMs: 100, maxMs: 1000 }), 1000);
  assert.equal(tunePeriodForChurn({ changesPerMin: 1000, minMs: 100, maxMs: 1000 }), 100); // 收敛到下限
  let prev = Infinity;
  for (let c = 0; c <= 20; c += 0.5) {
    const p = tunePeriodForChurn({ changesPerMin: c });
    assert.ok(p <= prev, `period should be non-increasing at churn=${c}`);
    assert.ok(p >= 5_000 && p <= 60_000);
    prev = p;
  }
  const args = { changesPerMin: 3 };
  assert.equal(tunePeriodForChurn(args), tunePeriodForChurn({ ...args }));
  assert.throws(() => tunePeriodForChurn({ changesPerMin: -1 }), RangeError);
  assert.throws(() => tunePeriodForChurn({ minMs: 1000, maxMs: 100 }), RangeError);
});

test('ema 平滑：首值取样本，之后按 α 混合', () => {
  assert.equal(ema(null, 10), 10);
  assert.equal(ema(100, 200, 0.5), 150);
  assert.equal(ema(100, 200, 1), 200);
  assert.throws(() => ema(10, -1), RangeError);
  assert.throws(() => ema(10, 20, 0), RangeError);
});

// ---------- 协调者：确定性脚本重放，扩缩容序列 ----------

function runCoordinatorScript() {
  const c = clock();
  const coord = createQuotaCoordinator({
    globalLimit: 16000,
    now: c.now,
    periodMs: 1000,   // 测试用静态周期；重放只走 force，周期门控另测
    emaAlpha: 1,       // 直接用最新样本，便于核对
    floorRatio: 0.5,
  });
  const snap = (plan) => JSON.stringify(Object.entries(plan.quotas).sort());

  for (let i = 0; i < 8; i++) coord.register(`inst-${i}`);
  const p0 = coord.reconcile({ force: true });
  const sig = [snap(p0)];
  assert.equal(coord.cycle, 1);
  assert.deepEqual(Object.values(p0.quotas), Array(8).fill(2000));

  c.tick(200);
  coord.report('inst-0', 100);
  for (let i = 1; i < 8; i++) coord.report(`inst-${i}`, 2000);

  c.tick(200);
  const p1 = coord.reconcile({ force: true });
  sig.push(snap(p1));
  assert.equal(sumQuotas(p1.quotas), 16000);
  assert.ok(p1.quotas['inst-0'] < p1.quotas['inst-1']); // 慢节点少分

  c.tick(200);
  coord.unregister('inst-7'); // 缩容：7 实例
  c.tick(200);
  const p2 = coord.reconcile({ force: true });
  sig.push(snap(p2));
  assert.equal(coord.memberIds().length, 7);
  assert.equal(sumQuotas(p2.quotas), 16000);
  assert.ok(!('inst-7' in p2.quotas));

  c.tick(200);
  coord.register('inst-8'); // 扩容：回到 8 实例（新实例无上报）
  c.tick(200);
  const p3 = coord.reconcile({ force: true });
  sig.push(snap(p3));
  assert.equal(coord.memberIds().length, 8);
  assert.equal(sumQuotas(p3.quotas), 16000);
  assert.ok('inst-8' in p3.quotas);
  assert.equal(coord.cycle, 4);

  return sig;
}

test('同一扩缩容+上报脚本重放两次，计划序列完全相同', () => {
  const a = runCoordinatorScript();
  const b = runCoordinatorScript();
  assert.deepEqual(b, a);
});

test('协调者周期门控：周期内重算返回同一计划且不增 cycle，到期后重算', () => {
  const c = clock();
  const coord = createQuotaCoordinator({ globalLimit: 100, now: c.now, periodMs: 1000 });
  coord.register('a');
  coord.register('b');
  const p1 = coord.reconcile();
  assert.equal(coord.cycle, 1);

  c.tick(500);
  const p2 = coord.reconcile();
  assert.equal(p2, p1); // 周期内
  assert.equal(coord.cycle, 1);

  c.tick(500); // 恰好 1000ms
  const p3 = coord.reconcile();
  assert.notEqual(p3, p1);
  assert.equal(coord.cycle, 2);
});

test('动态周期把 churn 频率接入协调者：8 个加入事件/分钟 => 周期 6667ms', () => {
  const c = clock();
  const coord = createQuotaCoordinator({
    globalLimit: 16000, now: c.now,
    churnWindowMs: 60_000, minPeriodMs: 5_000, maxPeriodMs: 60_000,
  });
  for (let i = 0; i < 8; i++) coord.register(`inst-${i}`);
  assert.equal(coord.periodMs(), tunePeriodForChurn({ changesPerMin: 8 }));
  assert.equal(coord.periodMs(), 6667);
});

test('协调者非法全局上限报错', () => {
  assert.throws(() => createQuotaCoordinator({ globalLimit: 0 }), RangeError);
});

// ---------- 实例本地执行面与协调者不可用兜底 ----------

test('createQuotaGuard 把额度接到本地令牌桶：q=3 取 3 拒 1，回填后恢复', () => {
  const c = clock();
  const g = createQuotaGuard({ quota: 3, now: c.now });
  assert.equal(g.quota, 3);
  assert.equal(g.take().ok, true);
  assert.equal(g.take().ok, true);
  assert.equal(g.take().ok, true);
  assert.equal(g.take().ok, false);
  c.tick(1000); // 3 QPS 回填 1 秒 -> 桶满
  assert.equal(g.take().ok, true);

  g.setQuota(5);
  assert.equal(g.quota, 5);
  assert.equal(g.take(5).ok, true);
  assert.equal(g.take().ok, false);
});

test('启动守卫：7 实例按 16000 本地算出 inst-0=2286 并直接执行，无需协调者', () => {
  const c = clock();
  const ids = Array.from({ length: 7 }, (_, i) => `inst-${i}`);
  const g = createStartupGuard({ globalLimit: 16000, instanceIds: ids, selfId: 'inst-0', now: c.now });
  assert.equal(g.quota, 2286);
  assert.equal(g.take(2286).ok, true);
  const rejected = g.take();
  assert.equal(rejected.ok, false);
  assert.ok(rejected.retryAfterMs >= 1); // 2286 QPS，缺 1 个令牌的等待约 0.44ms，向上取整为 1ms
});

test('协调者不可用时实例继续按最后额度限流；收到新计划后切换', () => {
  const c = clock();
  const g = createQuotaGuard({ quota: 2000, now: c.now }); // 8 实例启动均分
  assert.equal(g.take(2000).ok, true);
  assert.equal(g.take().ok, false);
  // 模拟协调者宕机：没有任何 setQuota 调用，本地守卫照常工作
  c.tick(1000);
  assert.equal(g.take(2000).ok, true);
  // 协调者恢复并下发 7 实例重算后的 inst-0 额度
  const plan = splitGlobal(16000, Array.from({ length: 7 }, (_, i) => `inst-${i}`));
  g.setQuota(plan.quotas['inst-0']);
  assert.equal(g.quota, 2286);
  assert.equal(g.take(2286).ok, true);
});

test('参数校验：空成员、重复 id、非法额度、未知 selfId 均报错', () => {
  assert.throws(() => splitGlobal(100, []), RangeError);
  assert.throws(() => splitGlobal(100, ['a', 'a']), RangeError);
  assert.throws(() => apportion(0, [{ id: 'a' }]), RangeError);
  assert.throws(() => reconcileQuotas({ globalLimit: 10, members: [] }), RangeError);
  assert.throws(() => reconcileQuotas({ globalLimit: 10, members: ['a'], floorRatio: 1.5 }), RangeError);
  assert.throws(() => startupQuota({ globalLimit: 10, instanceIds: ['a'], selfId: 'b' }), RangeError);
  assert.throws(() => createQuotaGuard({ quota: 0 }), RangeError);
  assert.throws(() => createQuotaGuard({ quota: 2 }).setQuota(-1), RangeError);
});
