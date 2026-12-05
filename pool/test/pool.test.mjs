
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from '../src/pool.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('首次创建连接', async () => {
  const p = createPool({ factory: () => ({ id: 1 }) });
  const c = await p.acquire();
  assert.equal(c.id, 1);
  assert.equal(p.stats.created, 1);
});
test('归还后复用不新建', async () => {
  const p = createPool({ factory: () => ({}) });
  const c = await p.acquire();
  p.release(c);
  const c2 = await p.acquire();
  assert.equal(c, c2);
  assert.equal(p.stats.created, 1);
});
test('达到上限后排队', async () => {
  const p = createPool({ max: 1, factory: () => ({}) });
  const a = await p.acquire();
  let got = null;
  const pending = p.acquire().then((c) => { got = c; });
  assert.equal(got, null);
  p.release(a);
  await pending;
  assert.equal(got, a);
});
test('归还非本池连接被拒', () => {
  const p = createPool({ factory: () => ({}) });
  assert.equal(p.release({}).reason, 'not_busy');
});
test('空闲超时后重建', async () => {
  const c = clock();
  const p = createPool({ factory: () => ({ id: Math.random() }), idleMs: 100, now: c.now });
  const a = await p.acquire();
  p.release(a);
  c.tick(200);
  const b = await p.acquire();
  assert.notEqual(a, b);
  assert.equal(p.stats.created, 2);
});
test('sweep 回收空闲', async () => {
  const c = clock();
  const p = createPool({ factory: () => ({}), idleMs: 100, now: c.now });
  const a = await p.acquire();
  p.release(a);
  c.tick(200);
  assert.equal(p.sweep(), 1);
  assert.equal(p.size, 0);
});
test('统计准确', async () => {
  const p = createPool({ max: 2, factory: () => ({}) });
  await p.acquire(); await p.acquire();
  assert.deepEqual([p.stats.busy, p.stats.free], [2, 0]);
});
