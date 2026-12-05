
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../src/queue.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('入队后可取', async () => {
  const q = createQueue();
  q.push('a');
  assert.equal((await q.claim()).payload, 'a');
});
test('空队列返回 null', async () => {
  assert.equal(await createQueue().claim(), null);
});
test('高优先级先出', async () => {
  const q = createQueue();
  q.push('low', { priority: 0 });
  q.push('high', { priority: 10 });
  assert.equal((await q.claim()).payload, 'high');
});
test('同优先级按入队顺序', async () => {
  const q = createQueue();
  q.push('a'); q.push('b');
  assert.equal((await q.claim()).payload, 'a');
});
test('ack 后不再可见', async () => {
  const q = createQueue();
  q.push('a');
  const m = await q.claim();
  q.ack(m.id);
  assert.equal(await q.claim(), null);
  assert.equal(q.stats.done, 1);
});
test('超时未确认重新可见', async () => {
  const c = clock();
  const q = createQueue({ visibilityMs: 100, now: c.now });
  q.push('a');
  await q.claim();
  c.tick(200);
  const again = await q.claim();
  assert.equal(again.payload, 'a');
  assert.equal(again.attempt, 1);
});
test('重试超上限进死信', async () => {
  const c = clock();
  const q = createQueue({ visibilityMs: 10, maxAttempt: 2, now: c.now });
  q.push('a');
  for (let i = 0; i < 3; i++) { await q.claim(); c.tick(20); }
  await q.claim();
  assert.ok(q.stats.dead >= 1);
});
test('ack 未知 id 返回 false', () => {
  assert.equal(createQueue().ack(999), false);
});
test('统计准确', async () => {
  const q = createQueue();
  q.push('a'); q.push('b');
  await q.claim();
  assert.deepEqual([q.stats.ready, q.stats.inflight], [1, 1]);
});
