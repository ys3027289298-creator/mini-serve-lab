
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveThroughput, instancesNeeded, planCapacity, simulate, compareStrategies } from '../src/backlog.mjs';

// 场景：单实例 20 条/秒，下游限流 50 次/秒，凌晨批量导入 30 万条

test('端到端吞吐取实例总速率与下游限流的较小值', () => {
  assert.equal(effectiveThroughput({ instances: 1, ratePerInstance: 20, downstreamLimit: 50 }), 20);
  assert.equal(effectiveThroughput({ instances: 3, ratePerInstance: 20, downstreamLimit: 50 }), 50);
});

test('实例数 = 下游限流 / 单实例速率向上取整，多配一台都是浪费', () => {
  assert.equal(instancesNeeded({ downstreamLimit: 50, ratePerInstance: 20 }), 3);
  const t3 = effectiveThroughput({ instances: 3, ratePerInstance: 20, downstreamLimit: 50 });
  const t4 = effectiveThroughput({ instances: 4, ratePerInstance: 20, downstreamLimit: 50 });
  assert.equal(t4, t3);
});

test('三个数：实例数、单实例速率、优先级划分', () => {
  const plan = planCapacity({ ratePerInstance: 20, downstreamLimit: 50, realtimeRate: 5 });
  assert.equal(plan.instances, 3);
  assert.equal(plan.ratePerInstance, 20);
  assert.equal(plan.throughput, 50);
  assert.deepEqual(plan.split, { realtime: 1, batch: 2 });
});

test('模拟消化耗时与解析式误差不超过两成', () => {
  const backlog = 30000;
  const tasks = Array.from({ length: backlog }, () => ({ arriveAt: 0 }));
  const r = simulate({
    tasks,
    consumers: Array.from({ length: 3 }, () => ({ rate: 20 })),
    downstreamLimit: 50,
  });
  const analytic = (backlog / 50) * 1000; // 600s
  assert.ok(Math.abs(r.finishedAt - analytic) / analytic < 0.2, `finishedAt=${r.finishedAt}`);
  const measured = r.completed / (r.finishedAt / 1000);
  assert.ok(Math.abs(measured - 50) / 50 < 0.2, `throughput=${measured}`);
});

test('单实例 30 万条要跑四个多小时', () => {
  const tasks = Array.from({ length: 300000 }, () => ({ arriveAt: 0 }));
  const r = simulate({ tasks, consumers: [{ rate: 20 }], downstreamLimit: 50 });
  const hours = r.finishedAt / 3600000;
  assert.ok(hours > 4 && hours < 4.2 + 0.2 * 4.2, `hours=${hours}`);
});

test('同一批任务重放两次完成时刻相同', () => {
  const tasks = [
    ...Array.from({ length: 500 }, (_, i) => ({ arriveAt: i * 3, class: 'batch' })),
    ...Array.from({ length: 50 }, (_, i) => ({ arriveAt: i * 30, class: 'realtime', priority: 10 })),
  ];
  const consumers = [{ rate: 20, classes: ['realtime'] }, { rate: 20 }, { rate: 20 }];
  const a = simulate({ tasks, consumers, downstreamLimit: 50 });
  const b = simulate({ tasks, consumers, downstreamLimit: 50 });
  assert.deepEqual(a, b);
});

test('队头阻塞：批量与实时同队列，实时任务要等批量跑完', () => {
  const batch = Array.from({ length: 2000 }, () => ({ arriveAt: 0, class: 'batch' }));
  const realtime = Array.from({ length: 50 }, () => ({ arriveAt: 1, class: 'realtime' }));
  const r = simulate({ tasks: [...batch, ...realtime], consumers: [{ rate: 20 }], downstreamLimit: 10000 });
  // 批量 2000 条 / 20 条每秒 ≈ 100s，实时任务平均等待在同一量级
  assert.ok(r.classes.realtime.avgWait > 50000, `avgWait=${r.classes.realtime.avgWait}`);
});

test('只挪队列不换消费者（同优先级）仍然阻塞；提优先级或隔离消费者才生效', () => {
  const batch = Array.from({ length: 2000 }, () => ({ arriveAt: 0, class: 'batch' }));
  const realtime = Array.from({ length: 50 }, () => ({ arriveAt: 1, class: 'realtime' }));
  // 反例：批量挪到“低优先级队列”，但同一批消费者处理，且实时没有更高优先级
  const shared = simulate({ tasks: [...batch, ...realtime], consumers: [{ rate: 20 }], downstreamLimit: 10000 });
  assert.ok(shared.classes.realtime.avgWait > 50000);
  // 修法一：实时任务提优先级，消费者按优先级取
  const prio = simulate({
    tasks: [...batch, ...realtime.map((t) => ({ ...t, priority: 10 }))],
    consumers: [{ rate: 20 }],
    downstreamLimit: 10000,
  });
  assert.ok(prio.classes.realtime.avgWait < 5000, `avgWait=${prio.classes.realtime.avgWait}`);
  // 修法二：消费者隔离，实时走独占通道
  const isolated = simulate({
    tasks: [...batch, ...realtime],
    consumers: [{ rate: 20, classes: ['batch'] }, { rate: 20, classes: ['realtime'] }],
    downstreamLimit: 10000,
  });
  assert.ok(isolated.classes.realtime.avgWait < 5000, `avgWait=${isolated.classes.realtime.avgWait}`);
});

test('两种积压处理对照：扩容不丢但慢，过期丢弃快但丢数据', () => {
  const r = compareStrategies({ backlog: 2000, ratePerInstance: 20, downstreamLimit: 50, ttlMs: 30000 });
  assert.equal(r.scaleUp.instances, 3);
  assert.equal(r.scaleUp.dropped, 0);
  // 扩容后 2000 条 / 50 条每秒 ≈ 40s
  assert.ok(Math.abs(r.scaleUp.finishedAt - 40000) / 40000 < 0.2, `finishedAt=${r.scaleUp.finishedAt}`);
  // 单实例 + 30s 过期：约前 600 条被消化，其余丢弃，耗时更短
  assert.ok(r.dropExpired.dropped > 0 && r.dropExpired.dropped < 2000);
  assert.ok(r.dropExpired.finishedAt < r.scaleUp.finishedAt);
});

test('没有消费者能处理的类别直接报错', () => {
  assert.throws(
    () => simulate({ tasks: [{ class: 'ghost' }], consumers: [{ rate: 1, classes: ['other'] }] }),
    /没有消费者能处理/
  );
});
