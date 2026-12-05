
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShutdown } from '../src/graceful.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('运行中接受请求', () => {
  assert.equal(createShutdown().accept().ok, true);
});
test('排空中拒绝新请求', () => {
  const s = createShutdown();
  s.begin();
  assert.equal(s.accept().reason, 'draining');
});
test('关闭后拒绝', () => {
  const s = createShutdown();
  s.begin(); s.tick();
  assert.equal(s.accept().reason, 'shutting_down');
});
test('请求归零则干净关闭', () => {
  const s = createShutdown();
  s.accept(); s.done();
  s.begin();
  assert.equal(s.tick().clean, true);
});
test('超时强制关闭并报残留', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.accept();
  s.begin();
  c.tick(200);
  const r = s.tick();
  assert.equal(r.clean, false);
  assert.equal(r.abandoned, 1);
});
test('超时前不关闭', () => {
  const c = clock();
  const s = createShutdown({ drainMs: 100, now: c.now });
  s.accept();
  s.begin();
  assert.equal(s.tick().phase, 'draining');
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
