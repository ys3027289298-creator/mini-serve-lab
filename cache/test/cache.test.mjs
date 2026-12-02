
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

test('回源 304 后刷新时间戳，不再二次回源', async () => {
  const cl = clock();
  let loads = 0, revalidations = 0;
  const c = createCache({ ttlMs: 100, now: cl.now });
  const etag = '"abc"';
  await c.set('k', 'old', { etag });
  cl.tick(200); // 过期
  const v = await c.getWithRevalidation('k', {
    revalidate: async () => { revalidations++; return { notModified: true, etag }; },
  });
  assert.equal(v, 'old'); // 304 复用旧 body
  assert.equal(revalidations, 1);
  // 时间戳已更新，TTL 内不再回源
  cl.tick(50);
  await c.getWithRevalidation('k', {
    revalidate: async () => { revalidations++; return { notModified: true, etag }; },
  });
  assert.equal(revalidations, 1);
});
test('回源 200 时更新内容与标记', async () => {
  const cl = clock();
  const c = createCache({ ttlMs: 100, now: cl.now });
  await c.set('k', 'old', { etag: '"v1"' });
  cl.tick(200);
  const v = await c.getWithRevalidation('k', {
    revalidate: async () => ({ value: 'new', etag: '"v2"' }),
  });
  assert.equal(v, 'new');
  assert.equal(c.etagOf('k'), '"v2"');
  assert.equal(c.entryOf('k').value, 'new');
});
test('没命中 304 时沿用旧的 etag 不动', async () => {
  const cl = clock();
  const c = createCache({ ttlMs: 100, now: cl.now });
  await c.set('k', 'old', { etag: '"v1"' });
  cl.tick(200);
  await c.getWithRevalidation('k', {
    revalidate: async () => ({ notModified: true }), // 不带新标记
  });
  assert.equal(c.etagOf('k'), '"v1"');
});
