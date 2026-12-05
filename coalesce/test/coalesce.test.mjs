
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCoalescer, keyOf } from '../src/coalesce.mjs';

test('并发只真发一次', async () => {
  const c = createCoalescer();
  let n = 0;
  const fn = async () => { n++; await new Promise((r) => setTimeout(r, 5)); return n; };
  const [a, b] = await Promise.all([c.run('k', fn), c.run('k', fn)]);
  assert.equal(n, 1);
  assert.equal(a, b);
});
test('不同键各自执行', async () => {
  const c = createCoalescer();
  let n = 0;
  const fn = async () => ++n;
  await Promise.all([c.run('a', fn), c.run('b', fn)]);
  assert.equal(n, 2);
});
test('完成后可再次执行', async () => {
  const c = createCoalescer();
  let n = 0;
  const fn = async () => ++n;
  await c.run('k', fn);
  await c.run('k', fn);
  assert.equal(n, 2);
});
test('执行后清空在途', async () => {
  const c = createCoalescer();
  await c.run('k', async () => 1);
  assert.equal(c.size, 0);
});
test('失败也会清空在途', async () => {
  const c = createCoalescer();
  await assert.rejects(c.run('k', async () => { throw new Error('x'); }));
  assert.equal(c.size, 0);
});
test('键排序后相同', () => {
  assert.equal(keyOf({ a: 1, b: 2 }), keyOf({ b: 2, a: 1 }));
});
test('不同值不同键', () => {
  assert.notEqual(keyOf({ a: 1 }), keyOf({ a: 2 }));
});
