// 首页缓存变化维度事故修复验证（Vary 维度键 + 命中率口径 + 维度边界 + 网关单一声明）。
// 运行：node cache/verify.mjs   （仓库根或 cache 目录均可）
// 全部检查通过 -> 写 cache/verification-results.json 并以 0 退出；任一失败 -> 退出码 1。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

import { createCache } from './src/cache.mjs';
import { createVaryCache, effectiveKeyRatio } from './src/vary-cache.mjs';
import {
  auditDimensions,
  contentDimensions,
  formatVary,
  evaluateDimensionChange,
  declarationDrift,
} from '../vary/src/vary.mjs';
import { createGateway } from '../gateway/src/gateway.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_VARY = 'Accept-Language, X-Device-Type';
const THRESHOLD = 0.2;

const checks = [];
const metrics = {};

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

// 首页内容模型：只随语言与设备类型变化
function renderHome({ language = 'zh-CN', device = 'desktop' } = {}) {
  const lang = language === 'en-US' ? 'en-US' : 'zh-CN';
  const mobile = device === 'mobile';
  const title = lang === 'zh-CN' ? '首页' : 'Home';
  const layout = mobile ? 'layout-mobile' : 'layout-desktop';
  const nav = lang === 'zh-CN'
    ? (mobile ? '首页|分类|我的' : '首页|分类|活动|关于|我的')
    : (mobile ? 'Home|Categories|Me' : 'Home|Categories|Deals|About|Me');
  return `<!doctype html><html lang="${lang}"><body class="${layout}"><h1>${title}</h1><nav>${nav}</nav></body></html>`;
}

function homeHeaders(language, device, extra = {}) {
  return { 'Accept-Language': language, 'X-Device-Type': device, ...extra };
}

// 60 个用户各访问一次，四个语言/设备桶各 15 人
function sparseTraffic(users = 60) {
  return Array.from({ length: users }, (_, i) => ({
    userId: `u-${1000 + i}`,
    language: i % 2 === 0 ? 'zh-CN' : 'en-US',
    device: Math.floor(i / 2) % 2 === 0 ? 'desktop' : 'mobile',
  }));
}

async function runTraffic(vary, traffic) {
  const cache = createVaryCache({ vary });
  for (const user of traffic) {
    await cache.get(
      { url: '/', headers: homeHeaders(user.language, user.device, { 'X-User-Id': user.userId }) },
      async () => renderHome({ language: user.language, device: user.device }),
    );
  }
  return cache.stats();
}

async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail ?? null });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'object' ? JSON.stringify(detail) : detail}` : ''}`);
  } catch (err) {
    checks.push({ name, ok: false, error: err.message });
    console.error(`  ✗ ${name}\n    ${err.stack ?? err.message}`);
    process.exitCode = 1;
  }
}

async function main() {
  console.log('首页缓存变化维度事故修复验证（Vary 键覆盖语言/设备 + 命中率口径 + 维度治理 + 网关透传）');

  // 1. 基线复现：旧缓存只按地址存，首个中文用户污染海外用户，TTL 回源后污染方向翻转
  await check('基线：无 Vary、URL 单键时首个中文用户把缓存定成中文桌面版', () => {
    const cl = makeClock();
    const oldCache = createCache({ ttlMs: 60_000, now: cl.now });
    let loads = 0;
    const oldHome = (h) => oldCache.get('/', async () => {
      loads += 1;
      return renderHome({ language: h['Accept-Language'], device: h['X-Device-Type'] });
    });
    return (async () => {
      const first = await oldHome(homeHeaders('zh-CN', 'desktop'));
      assert.match(first, /<h1>首页<\/h1>/);
      assert.match(first, /layout-desktop/);
      const poisoned = await oldHome(homeHeaders('en-US', 'mobile'));
      assert.match(poisoned, /<h1>首页<\/h1>/);
      assert.match(poisoned, /layout-desktop/);
      assert.equal(loads, 1);
      cl.tick(60_000);
      const healed = await oldHome(homeHeaders('en-US', 'mobile'));
      assert.match(healed, /<h1>Home<\/h1>/);
      assert.match(healed, /layout-mobile/);
      assert.equal(loads, 2);
      const flipped = await oldHome(homeHeaders('zh-CN', 'desktop'));
      assert.match(flipped, /<h1>Home<\/h1>/);
      metrics.baselinePoisoning = 'first-writer-wins per URL; refill flips the language';
      return { loadsAfterSequence: loads, contamination: 'zh-desktop served to en-mobile' };
    })();
  });

  // 2. 修复：两个维度编入键，四桶各 10 次请求
  await check('修复：语言+设备维度键使四个桶隔离，40 请求 4 次回源', async () => {
    const cache = createVaryCache({ vary: APP_VARY });
    const combos = [['zh-CN', 'desktop'], ['zh-CN', 'mobile'], ['en-US', 'desktop'], ['en-US', 'mobile']];
    for (const [language, device] of combos) {
      for (let i = 0; i < 10; i += 1) {
        const body = await cache.get(
          { url: '/', headers: homeHeaders(language, device) },
          async () => renderHome({ language, device }),
        );
        assert.equal(body, renderHome({ language, device }));
      }
    }
    const s = cache.stats();
    assert.equal(s.requests, 40);
    assert.equal(s.loads, 4);
    assert.equal(s.hits, 36);
    assert.equal(s.hitRate, 0.9);
    assert.equal(s.totalKeys, 4);
    assert.equal(s.effectiveKeys, 4);
    assert.equal(s.keyRatio, 1);
    metrics.fixed = { requests: s.requests, hits: s.hits, hitRate: s.hitRate, totalKeys: s.totalKeys, keyRatio: s.keyRatio };
    return metrics.fixed;
  });

  // 3. 题面式子
  await check('式子：命中比例 = 有效键数 / 总键数（3 键中 2 键被复用 -> 2/3）', async () => {
    const cache = createVaryCache({ vary: 'x-bucket' });
    for (const [bucket, times] of [['A', 2], ['B', 2], ['C', 1]]) {
      for (let i = 0; i < times; i += 1) {
        await cache.get({ url: '/', headers: { 'x-bucket': bucket } }, async () => bucket);
      }
    }
    const s = cache.stats();
    assert.equal(s.totalKeys, 3);
    assert.equal(s.effectiveKeys, 2);
    assert.equal(s.keyRatio, effectiveKeyRatio(2, 3));
    assert.equal(s.keyRatio, 2 / 3);
    return { effectiveKeys: 2, totalKeys: 3, ratio: s.keyRatio };
  });

  // 4. 维度边界审计
  await check('边界：审计判定语言与设备影响内容，X-User-Id 不影响', () => {
    const fieldOf = { 'accept-language': 'language', 'x-device-type': 'device', 'x-user-id': 'userId' };
    const probe = (name, value) => renderHome({ language: 'zh-CN', device: 'desktop', [fieldOf[name]]: value });
    const audit = auditDimensions(
      ['Accept-Language', 'X-Device-Type', 'X-User-Id'],
      probe,
      {
        'accept-language': ['zh-CN', 'en-US'],
        'x-device-type': ['mobile', 'desktop'],
        'x-user-id': ['u-1', 'u-2', 'u-3'],
      },
    );
    assert.deepEqual(contentDimensions(audit), ['accept-language', 'x-device-type']);
    assert.equal(formatVary(contentDimensions(audit)), 'accept-language, x-device-type');
    metrics.audit = audit.map((d) => ({ header: d.header, changesContent: d.changesContent }));
    return metrics.audit;
  });

  // 5. 过度维度
  await check('过度维度：加入 X-User-Id 后 60 用户 60 键、零命中，键比例掉到 0', async () => {
    const traffic = sparseTraffic(60);
    const bad = await runTraffic(`${APP_VARY}, X-User-Id`, traffic);
    assert.equal(bad.totalKeys, 60);
    assert.equal(bad.effectiveKeys, 0);
    assert.equal(bad.keyRatio, 0);
    assert.equal(bad.hitRate, 0);
    assert.equal(bad.loads, 60);
    metrics.overDimension = { users: 60, totalKeys: bad.totalKeys, effectiveKeys: bad.effectiveKeys, keyRatio: bad.keyRatio };
    return metrics.overDimension;
  });

  // 6. 两成复查阈值
  await check(`复查规则：命中率下降超过 ${THRESHOLD}（两成）触发维度设计复查，边界严格大于`, () => {
    const traffic = sparseTraffic(60);
    return (async () => {
      const good = await runTraffic(APP_VARY, traffic);
      const bad = await runTraffic(`${APP_VARY}, X-User-Id`, traffic);
      const review = evaluateDimensionChange({ baselineRatio: good.hitRate, currentRatio: bad.hitRate });
      assert.equal(review.reviewRequired, true);
      assert.ok(review.drop > THRESHOLD);
      const boundary = evaluateDimensionChange({ baselineRatio: 0.5, currentRatio: 0.3, threshold: THRESHOLD });
      assert.equal(boundary.drop, 0.2);
      assert.equal(boundary.reviewRequired, false);
      const small = evaluateDimensionChange({ baselineRatio: 0.9, currentRatio: 0.85, threshold: THRESHOLD });
      assert.equal(small.reviewRequired, false);
      metrics.thresholdReview = {
        goodHitRate: good.hitRate,
        badHitRate: bad.hitRate,
        drop: review.drop,
        reviewRequired: review.reviewRequired,
      };
      return metrics.thresholdReview;
    })();
  });

  // 7. 移除用户标识后恢复
  await check('恢复：移除用户标识后同一批流量回到 56/60 命中、4 个有效键', async () => {
    const traffic = sparseTraffic(60);
    const recovered = await runTraffic(APP_VARY, traffic);
    assert.equal(recovered.totalKeys, 4);
    assert.equal(recovered.effectiveKeys, 4);
    assert.equal(recovered.hits, 56);
    assert.equal(recovered.hitRate, 56 / 60);
    assert.equal(recovered.keyRatio, 1);
    metrics.recovered = { hitRate: recovered.hitRate, keyRatio: recovered.keyRatio, totalKeys: recovered.totalKeys };
    return metrics.recovered;
  });

  // 8. 网关双声明漂移
  await check('单一来源：网关旧维度表缺设备维、私加用户维都被漂移检查检出', () => {
    const missing = declarationDrift(APP_VARY, 'Accept-Language');
    const extra = declarationDrift(APP_VARY, `${APP_VARY}, X-User-Id`);
    const same = declarationDrift(APP_VARY, 'X-Device-Type, Accept-Language');
    assert.deepEqual(missing.missingAtGateway, ['x-device-type']);
    assert.equal(missing.consistent, false);
    assert.deepEqual(extra.extraAtGateway, ['x-user-id']);
    assert.equal(extra.consistent, false);
    assert.equal(same.consistent, true);
    metrics.drift = { missingDevice: missing.missingAtGateway, extraUser: extra.extraAtGateway };
    return metrics.drift;
  });

  // 9. 旧网关表的边缘串内容
  await check('反例复现：网关只按语言建键时，同语言不同设备的请求串到桌面版', async () => {
    const legacyEdge = createVaryCache({ vary: 'Accept-Language' });
    await legacyEdge.get({ url: '/', headers: homeHeaders('en-US', 'desktop') }, async () => renderHome({ language: 'en-US', device: 'desktop' }));
    const contaminated = await legacyEdge.get(
      { url: '/', headers: homeHeaders('en-US', 'mobile') },
      async () => renderHome({ language: 'en-US', device: 'mobile' }),
    );
    assert.match(contaminated, /layout-desktop/);
    return { edgeContamination: 'en-US-mobile served layout-desktop' };
  });

  // 10. 收敛后的网关
  await check('收敛网关：应用声明、网关透传 Vary，HIT/MISS 与四个桶内容正确', async () => {
    const gateway = createGateway({
      appVary: APP_VARY,
      upstream: async (request) => ({
        status: 200,
        headers: { Vary: APP_VARY },
        body: renderHome({
          language: request.headers['Accept-Language'],
          device: request.headers['X-Device-Type'],
        }),
      }),
    });
    const mobile1 = await gateway.handle({ url: '/', headers: homeHeaders('en-US', 'mobile') });
    const desktop1 = await gateway.handle({ url: '/', headers: homeHeaders('en-US', 'desktop') });
    const mobile2 = await gateway.handle({ url: '/', headers: homeHeaders('en-US', 'mobile') });
    assert.equal(mobile1.cacheStatus, 'MISS');
    assert.equal(desktop1.cacheStatus, 'MISS');
    assert.equal(mobile2.cacheStatus, 'HIT');
    assert.equal(mobile2.headers.Vary, APP_VARY);
    assert.match(mobile1.body, /layout-mobile/);
    assert.match(desktop1.body, /layout-desktop/);
    assert.match(mobile2.body, /layout-mobile/);
    assert.equal(gateway.checkDeclaration(APP_VARY).consistent, true);
    const s = gateway.stats();
    assert.equal(s.loads, 2);
    assert.equal(s.hits, 1);
    return { cacheStatus: [mobile1.cacheStatus, desktop1.cacheStatus, mobile2.cacheStatus], gatewayHitRate: s.hitRate };
  });

  // 11. 全头反例
  await check('极端反例：所有请求头都进维度时 20 个请求产生 20 个键、零命中', async () => {
    const names = ['accept', 'accept-language', 'accept-encoding', 'user-agent', 'x-device-type', 'x-request-id', 'x-user-id', 'authorization', 'cookie', 'connection'];
    const cache = createVaryCache({ vary: names });
    const headersOf = (i) => ({
      accept: 'text/html',
      'accept-language': 'zh-CN',
      'accept-encoding': 'gzip',
      'user-agent': 'Mozilla/5.0',
      'x-device-type': 'desktop',
      'x-request-id': `req-${i}`,
      'x-user-id': `u-${i}`,
      authorization: `Bearer ${i}`,
      cookie: `session=${i}`,
      connection: 'keep-alive',
    });
    const bodies = [];
    for (let i = 0; i < 20; i += 1) {
      bodies.push(await cache.get({ url: '/', headers: headersOf(i) }, async () => renderHome({ language: 'zh-CN', device: 'desktop' })));
    }
    const s = cache.stats();
    assert.equal(s.totalKeys, 20);
    assert.equal(s.hits, 0);
    assert.equal(s.keyRatio, 0);
    assert.ok(bodies.every((b) => b === renderHome({ language: 'zh-CN', device: 'desktop' })));
    metrics.allHeadersExtreme = { requests: 20, keys: s.totalKeys, hits: s.hits };
    return metrics.allHeadersExtreme;
  });

  // 12. 原有 cache 模块行为保持
  await check('回归：原有 createCache 的 TTL、失效与版本号行为不变', async () => {
    const cl = makeClock();
    let calls = 0;
    const cache = createCache({ ttlMs: 100, now: cl.now });
    await cache.get('k', async () => { calls += 1; return 1; });
    cl.tick(101);
    await cache.get('k', async () => { calls += 1; return 2; });
    assert.equal(calls, 2);
    cache.invalidate('k');
    assert.equal(cache.versionOf('k'), 1);
    assert.equal(cache.size(), 0);
    return { ttlReloads: calls, versionAfterInvalidate: cache.versionOf('k') };
  });

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const report = {
    generatedAt: new Date().toISOString(),
    module: 'cache',
    scenario: 'homepage Chinese contamination from URL-only cache; Vary dimensions language + device; dimension governance and gateway single declaration',
    taskUid: 'reczz28iA15GBQY3',
    totalChecks: checks.length,
    passed,
    failed,
    metrics,
    checks,
  };
  writeFileSync(join(HERE, 'verification-results.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n验证结果：${passed}/${checks.length} 通过；结构化结果已写入 cache/verification-results.json`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('verify 运行失败：', err);
  process.exit(1);
});
