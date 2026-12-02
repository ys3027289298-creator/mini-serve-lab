
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShutdown } from '../src/graceful.mjs';

function clock(start = 0) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; } };
}

test('运行中健康且接受请求', () => {
  const s = createShutdown();
  assert.equal(s.healthy(), true);
  assert.equal(s.accept().ok, true);
});

test('begin 先只翻健康检查，请求仍接住', () => {
  const s = createShutdown();
  s.begin();
  assert.equal(s.phase, 'unhealthy');
  assert.equal(s.healthy(), false);
  assert.equal(s.accept().ok, true);
});

test('未满摘除窗口不进入 draining', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.begin();
  c.tick(99);
  assert.equal(s.tick().phase, 'unhealthy');
});

test('摘除窗口 = 健康检查周期 × 2，到点才停止接新连接', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.accept();                                // 留一个在途，避免立刻 closed
  s.begin();
  c.tick(100);
  assert.equal(s.tick().phase, 'draining');
  assert.equal(s.accept().reason, 'draining');
});

test('closed 后一律拒绝', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.begin();
  c.tick(100);
  s.tick();              // -> draining
  assert.equal(s.tick().phase, 'closed'); // 无在途，立刻干净关闭
  assert.equal(s.accept().reason, 'shutting_down');
  assert.equal(s.healthy(), false);
});

test('请求归零则干净关闭', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.accept(); s.done();
  s.begin();
  c.tick(100);
  // 无在途：进入 draining 的同一个 tick 即干净关闭
  assert.equal(s.tick().clean, true);
});

test('在途请求未跑完则保持 draining', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, p99Ms: 500, now: c.now });
  s.accept();
  s.begin();
  c.tick(100);
  s.tick();                                  // -> draining，1 个在途
  c.tick(200);
  assert.equal(s.tick().phase, 'draining');  // 年龄 300 < p99 500
});

test('请求年龄超过 p99 强制关闭并记日志', () => {
  const c = clock();
  const logs = [];
  const s = createShutdown({ drainMs: 100, p99Ms: 500, now: c.now, logger: { warn: (l) => logs.push(l) } });
  s.accept();                                // 0 时刻接入
  s.begin();
  c.tick(100);
  s.tick();                                  // -> draining，请求年龄 100
  c.tick(399);                               // 年龄 499 < 500
  assert.equal(s.tick().phase, 'draining');
  c.tick(1);                                 // 年龄 500 >= p99
  const r = s.tick();
  assert.equal(r.clean, false);
  assert.equal(r.reason, 'p99_exceeded');
  assert.equal(r.abandoned, 1);
  assert.equal(logs[0].msg, 'graceful_shutdown_force_close');
  assert.equal(logs[0].overdueRequests, 1);
});

test('p99 内跑完的请求不触发强制关闭', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, p99Ms: 500, now: c.now });
  s.accept();
  s.begin();
  c.tick(100);
  s.tick();
  c.tick(300);                               // 年龄 400 < 500
  assert.equal(s.tick().phase, 'draining');
  s.done();
  assert.equal(s.tick().clean, true);
});

test('长连接单独计数，未到时长阻止干净关闭', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, maxConnMs: 500, now: c.now });
  assert.equal(s.acceptLong('sse-1').ok, true);
  s.begin();
  c.tick(100);
  s.tick();                                  // -> draining
  assert.equal(s.longConnectionCount, 1);
  assert.equal(s.tick().phase, 'draining');  // 普通请求归零但长连接还在
});

test('长连接按连接时长强制关闭并记日志', () => {
  const c = clock();
  const logs = [];
  const s = createShutdown({ drainMs: 100, maxConnMs: 500, now: c.now, logger: { warn: (l) => logs.push(l) } });
  s.acceptLong('sse-1');
  s.begin();
  c.tick(100);
  s.tick();
  c.tick(400);                               // 连接年龄 500
  const r = s.tick();
  assert.equal(r.clean, false);
  assert.equal(r.reason, 'conn_age_exceeded');
  assert.equal(logs[0].connId, 'sse-1');
});

test('draining 起拒绝新长连接', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.accept();                                // 留在途，保持在 draining
  s.begin();
  c.tick(100);
  s.tick();
  assert.equal(s.phase, 'draining');
  assert.equal(s.acceptLong('sse-2').reason, 'draining');
});

test('重复 begin 被拒', () => {
  const s = createShutdown();
  s.begin();
  assert.equal(s.begin().reason, 'already');
});

test('关闭钩子逆序执行', async () => {
  const s = createShutdown();
  const order = [];
  s.onClose(() => { order.push('a'); });
  s.onClose(() => { order.push('b'); });
  await s.close();
  assert.deepEqual(order, ['b', 'a']);
});
