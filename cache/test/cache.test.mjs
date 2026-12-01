
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache } from '../src/cache.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('首次穿透加载', async () => {
  let calls = 0;
  const c = createCache();
  const v = await c.get('k', async () => { calls++; return 1; });
  assert.equal(v, 1);
  assert.equal(calls, 1);
});
test('二次命中不加载', async () => {
  let calls = 0;
  const c = createCache();
  await c.get('k', async () => { calls++; return 1; });
  await c.get('k', async () => { calls++; return 2; });
  assert.equal(calls, 1);
});
test('TTL 过期后重加载', async () => {
  const cl = clock();
  let calls = 0;
  const c = createCache({ ttlMs: 100, now: cl.now });
  await c.get('k', async () => { calls++; return 1; });
  cl.tick(200);
  await c.get('k', async () => { calls++; return 2; });
  assert.equal(calls, 2);
});
test('并发只加载一次', async () => {
  let calls = 0;
  const c = createCache();
  await Promise.all([c.get('k', async () => { calls++; await new Promise(r => setTimeout(r, 5)); return 1; })]);
  await Promise.all([c.get('k', async () => { calls++; return 2; })]);
  assert.equal(calls, 1);
});
test('失效后重加载', async () => {
  let calls = 0;
  const c = createCache();
  await c.get('k', async () => { calls++; return 1; });
  c.invalidate('k');
  await c.get('k', async () => { calls++; return 2; });
  assert.equal(calls, 2);
});
test('失效递增版本号', () => {
  const c = createCache();
  assert.equal(c.versionOf('k'), 0);
  c.invalidate('k');
  assert.equal(c.versionOf('k'), 1);
});
test('未失效版本号不变', async () => {
  const c = createCache();
  await c.get('k', async () => 1);
  assert.equal(c.versionOf('k'), 0);
});
test('不同键独立', async () => {
  const c = createCache();
  await c.get('a', async () => 1);
  await c.get('b', async () => 2);
  assert.equal(c.size(), 2);
});
test('加载抛错不缓存', async () => {
  const c = createCache();
  await assert.rejects(() => c.get('k', async () => { throw new Error('x'); }));
  assert.equal(c.size(), 0);
});
test('加载抛错后可重试', async () => {
  const c = createCache();
  await assert.rejects(() => c.get('k', async () => { throw new Error('x'); }));
  const v = await c.get('k', async () => 42);
  assert.equal(v, 42);
});
