
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache } from '../src/cache.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('空结果默认不缓存：每次都重新加载', async () => {
  let calls = 0;
  const c = createCache();
  const load = async () => { calls++; return []; };
  await c.get('p', load);
  await c.get('p', load);
  assert.equal(calls, 2);
  assert.equal(c.size(), 0);
});

test('空串也视为空结果', async () => {
  const c = createCache();
  let calls = 0;
  await c.get('p', async () => { calls++; return ''; });
  await c.get('p', async () => { calls++; return ''; });
  assert.equal(calls, 2);
});

test('打开 cacheEmpty 后空结果走短 TTL，过期即重查', async () => {
  const cl = clock();
  let calls = 0;
  const c = createCache({ ttlMs: 60_000, emptyTtlMs: 100, cacheEmpty: true, now: cl.now });
  const load = async () => { calls++; return []; };
  await c.get('p', load);
  await c.get('p', load);
  assert.equal(calls, 1, '短 TTL 内命中，不重查');
  cl.tick(150);
  await c.get('p', load);
  assert.equal(calls, 2, '超过空结果短 TTL 后重查，错误不会持续整个常规 TTL');
});

test('非空结果仍走常规 TTL，不受 emptyTtl 影响', async () => {
  const cl = clock();
  let calls = 0;
  const c = createCache({ ttlMs: 1000, emptyTtlMs: 100, cacheEmpty: true, now: cl.now });
  await c.get('p', async () => { calls++; return [1, 2]; });
  cl.tick(500);
  await c.get('p', async () => { calls++; return [1, 2]; });
  assert.equal(calls, 1);
});

test('分词修复后下一次请求立刻拿到非空（不缓存空值的核心收益）', async () => {
  const c = createCache();
  let backend = [];
  const r1 = await c.get('p', async () => backend);
  assert.deepEqual(r1, []);
  backend = [{ term: 'redis' }]; // 词典/分词修复
  const r2 = await c.get('p', async () => backend);
  assert.deepEqual(r2, [{ term: 'redis' }]);
});

test('自定义空判定（如 null 也算空）', async () => {
  const c = createCache({ isEmpty: (v) => v == null });
  let calls = 0;
  await c.get('p', async () => { calls++; return null; });
  await c.get('p', async () => { calls++; return null; });
  assert.equal(calls, 2);
});

test('set 支持键级 TTL 覆盖', async () => {
  const cl = clock();
  const c = createCache({ ttlMs: 1000, now: cl.now });
  c.set('k', 'v', { ttl: 10 });
  cl.tick(50);
  let calls = 0;
  await c.get('k', async () => { calls++; return 'fresh'; });
  assert.equal(calls, 1);
});

test('重放确定：同一 loader 两次 get 结果一致', async () => {
  const c = createCache();
  const a = await c.get('p', async () => [1, 2, 3]);
  const b = await c.get('p', async () => [1, 2, 3]);
  assert.deepEqual(a, b);
});
