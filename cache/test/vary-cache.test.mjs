
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVaryCache, hitRate, effectiveKeyRatio } from '../src/vary-cache.mjs';

const VARY = 'accept-language, x-device-type';

function clock(start = 1000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

function req(language, device, headers = {}) {
  return { url: '/', headers: { 'accept-language': language, 'x-device-type': device, ...headers } };
}

test('首次穿透加载，二次同维度命中', async () => {
  let calls = 0;
  const cache = createVaryCache({ vary: VARY });
  const value = await cache.get(req('zh-CN', 'desktop'), async () => {
    calls += 1;
    return 'zh-desktop';
  });
  assert.equal(value, 'zh-desktop');
  assert.equal(await cache.get(req('zh-CN', 'desktop'), async () => { calls += 1; return 'x'; }), 'zh-desktop');
  assert.equal(calls, 1);
  const s = cache.stats();
  assert.equal(s.requests, 2);
  assert.equal(s.hits, 1);
  assert.equal(s.misses, 1);
  assert.equal(s.hitRate, 0.5);
});

test('语言或设备不同使用独立缓存键，各自回源', async () => {
  let calls = 0;
  const cache = createVaryCache({ vary: VARY });
  const loader = async (request) => {
    calls += 1;
    return `${request.headers['accept-language']}-${request.headers['x-device-type']}`;
  };
  assert.equal(await cache.get(req('zh-CN', 'desktop'), loader), 'zh-CN-desktop');
  assert.equal(await cache.get(req('en-US', 'mobile'), loader), 'en-US-mobile');
  assert.equal(await cache.get(req('zh-CN', 'mobile'), loader), 'zh-CN-mobile');
  assert.equal(calls, 3);
  assert.equal(cache.size(), 3);
  const s = cache.stats();
  assert.equal(s.totalKeys, 3);
  assert.equal(s.effectiveKeys, 0);
  assert.equal(s.keyRatio, 0);
});

test('同维度重复请求让每个键成为有效键', async () => {
  const cache = createVaryCache({ vary: VARY });
  await cache.get(req('zh-CN', 'desktop'), async () => 'a');
  await cache.get(req('zh-CN', 'desktop'), async () => 'a');
  await cache.get(req('en-US', 'mobile'), async () => 'b');
  await cache.get(req('en-US', 'mobile'), async () => 'b');
  const s = cache.stats();
  assert.equal(s.totalKeys, 2);
  assert.equal(s.effectiveKeys, 2);
  assert.equal(s.keyRatio, 1);
  assert.equal(s.hitRate, 0.5);
});

test('键口径式子：有效键数除以总键数', () => {
  assert.equal(effectiveKeyRatio(2, 3), 2 / 3);
  assert.equal(effectiveKeyRatio(0, 0), 0);
  assert.equal(hitRate(7, 10), 0.7);
  assert.equal(hitRate(0, 0), 0);
});

test('请求头大小写写法不影响同键', async () => {
  const cache = createVaryCache({ vary: VARY });
  const r1 = { url: '/', headers: { 'Accept-Language': 'zh-CN', 'X-Device-Type': 'desktop' } };
  const r2 = { url: '/', headers: { 'accept-language': 'zh-CN', 'x-device-type': 'desktop' } };
  assert.equal(cache.keyFor(r1), cache.keyFor(r2));
  await cache.get(r1, async () => 'same');
  const meta = await cache.getWithMeta(r2, async () => 'other');
  assert.equal(meta.cached, true);
  assert.equal(meta.value, 'same');
});

test('缺维度头的请求稳定落在空取值键', async () => {
  const cache = createVaryCache({ vary: VARY });
  const r1 = { url: '/', headers: {} };
  const r2 = { url: '/', headers: { 'accept-language': '', 'x-device-type': '' } };
  assert.equal(cache.keyFor(r1), cache.keyFor(r2));
  await cache.get(r1, async () => 'default');
  assert.equal((await cache.getWithMeta(r2, async () => 'x')).cached, true);
});

test('TTL 过期后按维度键重新加载', async () => {
  const cl = clock();
  let calls = 0;
  const cache = createVaryCache({ vary: VARY, ttlMs: 100, now: cl.now });
  const loader = async () => { calls += 1; return calls; };
  assert.equal(await cache.get(req('zh-CN', 'desktop'), loader), 1);
  cl.tick(50);
  assert.equal(await cache.get(req('zh-CN', 'desktop'), loader), 1);
  cl.tick(50);
  assert.equal(await cache.get(req('zh-CN', 'desktop'), loader), 2);
  assert.equal(calls, 2);
});

test('并发同维度请求只加载一次', async () => {
  let calls = 0;
  const cache = createVaryCache({ vary: VARY });
  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 5));
    return 'v';
  };
  const [a, b] = await Promise.all([
    cache.get(req('zh-CN', 'desktop'), loader),
    cache.get(req('zh-CN', 'desktop'), loader),
  ]);
  assert.equal(a, 'v');
  assert.equal(b, 'v');
  assert.equal(calls, 1);
});

test('getWithMeta 报告命中与否', async () => {
  const cache = createVaryCache({ vary: VARY });
  const first = await cache.getWithMeta(req('zh-CN', 'desktop'), async () => 'v');
  const second = await cache.getWithMeta(req('zh-CN', 'desktop'), async () => 'w');
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(second.value, 'v');
});

test('失效指定维度键后重新加载，不影响其他维度', async () => {
  const cache = createVaryCache({ vary: VARY });
  await cache.get(req('zh-CN', 'desktop'), async () => 'zh-d');
  await cache.get(req('en-US', 'mobile'), async () => 'en-m');
  cache.invalidate(req('zh-CN', 'desktop'));
  const zh = await cache.getWithMeta(req('zh-CN', 'desktop'), async () => 'zh-d-2');
  const en = await cache.getWithMeta(req('en-US', 'mobile'), async () => 'en-m-2');
  assert.equal(zh.cached, false);
  assert.equal(zh.value, 'zh-d-2');
  assert.equal(en.cached, true);
  assert.equal(en.value, 'en-m');
});

test('invalidateKey 接受复合键', async () => {
  const cache = createVaryCache({ vary: VARY });
  const key = cache.keyFor(req('zh-CN', 'desktop'));
  await cache.get(req('zh-CN', 'desktop'), async () => 'v');
  cache.invalidateKey(key);
  assert.equal((await cache.getWithMeta(req('zh-CN', 'desktop'), async () => 'v2')).cached, false);
});

test('字符串请求地址按无额外头处理', async () => {
  const cache = createVaryCache({ vary: '' });
  await cache.get('/api/x', async () => 1);
  assert.equal((await cache.getWithMeta('/api/x', async () => 2)).cached, true);
});

test('Vary 星号拒绝建立缓存', () => {
  assert.throws(() => createVaryCache({ vary: '*' }), /Vary: \*/);
});

test('高基数身份维度让每个键只被用一次，键口径比例接近零', async () => {
  const cache = createVaryCache({ vary: 'accept-language, x-user-id' });
  for (let i = 0; i < 30; i += 1) {
    await cache.get(
      { url: '/', headers: { 'accept-language': i % 2 ? 'en-US' : 'zh-CN', 'x-user-id': `u-${i}` } },
      async () => `page-${i}`,
    );
  }
  const s = cache.stats();
  assert.equal(s.totalKeys, 30);
  assert.equal(s.effectiveKeys, 0);
  assert.equal(s.keyRatio, 0);
  assert.equal(s.hitRate, 0);
});
