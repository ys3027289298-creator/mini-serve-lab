
// 首页中文串缓存事故的端到端复现与修复验证。
// 题面链路：首页响应不声明 Vary，缓存只按地址存，首个中文用户把整份缓存定成中文；
// 内容实际依赖 Accept-Language 与 X-Device-Type 两个请求头；
// 修复后再验证键口径命中率、用户标识过度维度、两成复查阈值、网关单一声明与全头反例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache } from '../src/cache.mjs';
import { createVaryCache, effectiveKeyRatio } from '../src/vary-cache.mjs';
import {
  auditDimensions,
  contentDimensions,
  formatVary,
  evaluateDimensionChange,
  declarationDrift,
} from '../../vary/src/vary.mjs';
import { createGateway } from '../../gateway/src/gateway.mjs';

const APP_VARY = 'Accept-Language, X-Device-Type';
const APP_DIMS = ['accept-language', 'x-device-type'];

// 首页内容模型：文案随语言变化，布局与导航随设备类型变化；与用户标识无关
function renderHome({ language = 'zh-CN', device = 'desktop', userId = null } = {}) {
  const lang = language === 'en-US' ? 'en-US' : 'zh-CN';
  const isMobile = device === 'mobile';
  const copy = lang === 'zh-CN'
    ? { title: '首页', welcome: '欢迎回来', nav: isMobile ? ['首页', '分类', '我的'] : ['首页', '分类', '活动', '关于', '我的'] }
    : { title: 'Home', welcome: 'Welcome back', nav: isMobile ? ['Home', 'Categories', 'Me'] : ['Home', 'Categories', 'Deals', 'About', 'Me'] };
  const layout = isMobile ? 'layout-mobile' : 'layout-desktop';
  // 用户标识不进入公共首页内容：同一语言与设备下，无论哪个用户看到的页面完全一致
  return [
    `<!doctype html><html lang="${lang}"><body class="${layout}">`,
    `<h1>${copy.title}</h1>`,
    `<nav>${copy.nav.join('|')}</nav>`,
    `<p>${copy.welcome}</p></body></html>`,
  ].join('');
}

function homeRequest(language, device, extra = {}) {
  return { url: '/', headers: { 'Accept-Language': language, 'X-Device-Type': device, ...extra } };
}

function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; return t; } };
}

// 60 个不同用户各访问一次首页，语言与设备在四个维度桶之间均匀分布（每桶 15 人）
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
      homeRequest(user.language, user.device, { 'X-User-Id': user.userId }),
      async () => renderHome({ language: user.language, device: user.device, userId: user.userId }),
    );
  }
  return cache.stats();
}

test('事故复现：无 Vary 且只按地址缓存，首个中文用户把整份缓存定成中文桌面版', async () => {
  const cl = clock();
  const oldCache = createCache({ ttlMs: 60_000, now: cl.now });
  let loads = 0;
  const oldHome = (headers) => oldCache.get('/', async () => {
    loads += 1;
    return renderHome({ language: headers['Accept-Language'], device: headers['X-Device-Type'] });
  });

  // 第一个访问的是中文桌面用户， miss 回源后整份缓存写成中文桌面版
  const first = await oldHome({ 'Accept-Language': 'zh-CN', 'X-Device-Type': 'desktop' });
  assert.match(first, /<h1>首页<\/h1>/);
  assert.match(first, /layout-desktop/);

  // 海外英文移动用户打开首页，命中的是地址键下那份中文桌面副本
  const overseasHeaders = { 'Accept-Language': 'en-US', 'X-Device-Type': 'mobile' };
  const poisoned = await oldHome(overseasHeaders);
  assert.match(poisoned, /<h1>首页<\/h1>/);
  assert.match(poisoned, /layout-desktop/);
  assert.doesNotMatch(poisoned, /<h1>Home<\/h1>/);
  assert.equal(loads, 1);

  //  TTL 窗口内刷新几次都拿到同一份污染副本，客服侧没有稳定规律
  for (let i = 0; i < 3; i += 1) {
    const refresh = await oldHome(overseasHeaders);
    assert.match(refresh, /<h1>首页<\/h1>/);
  }
  assert.equal(loads, 1);

  // 过期后海外用户的一次请求触发回源，写入英文移动版，这次刷新看起来“正常了”
  cl.tick(60_000);
  const healed = await oldHome(overseasHeaders);
  assert.match(healed, /<h1>Home<\/h1>/);
  assert.match(healed, /layout-mobile/);
  assert.equal(loads, 2);

  // 但键仍然只有地址：下一个中文桌面用户又会命中英文移动版，污染方向翻转
  const zhAfter = await oldHome({ 'Accept-Language': 'zh-CN', 'X-Device-Type': 'desktop' });
  assert.match(zhAfter, /<h1>Home<\/h1>/);
  assert.match(zhAfter, /layout-mobile/);

  // 再过期、再由中文用户回源，内容才变回中文桌面；谁触发回源决定缓存内容
  cl.tick(60_000);
  const zhHealed = await oldHome({ 'Accept-Language': 'zh-CN', 'X-Device-Type': 'desktop' });
  assert.match(zhHealed, /<h1>首页<\/h1>/);
  assert.match(zhHealed, /layout-desktop/);
  assert.equal(loads, 3);
});

test('修复：声明语言与设备两个维度并编入缓存键，四个维度桶内容互不串', async () => {
  const cache = createVaryCache({ vary: APP_VARY });
  const combos = [
    ['zh-CN', 'desktop'],
    ['zh-CN', 'mobile'],
    ['en-US', 'desktop'],
    ['en-US', 'mobile'],
  ];

  for (const [language, device] of combos) {
    for (let round = 0; round < 10; round += 1) {
      const body = await cache.get(
        homeRequest(language, device),
        async () => renderHome({ language, device }),
      );
      assert.equal(body, renderHome({ language, device }));
      assert.match(body, new RegExp(`<html lang="${language}"`));
      assert.match(body, new RegExp(`class="layout-${device}"`));
    }
  }

  const s = cache.stats();
  assert.equal(s.requests, 40);
  assert.equal(s.misses, 4);
  assert.equal(s.hits, 36);
  assert.equal(s.loads, 4);
  assert.equal(s.hitRate, 0.9);
  assert.equal(s.totalKeys, 4);
  assert.equal(s.effectiveKeys, 4);
  assert.equal(s.keyRatio, 1);
  assert.equal(cache.varyHeader(), APP_DIMS.join(', '));
});

test('命中率式子：有效键数除以总键数', async () => {
  const cache = createVaryCache({ vary: 'x-bucket' });
  // A、B 两个键各被复用一次，C 键只出现一次
  await cache.get({ url: '/', headers: { 'x-bucket': 'A' } }, async () => 'A');
  await cache.get({ url: '/', headers: { 'x-bucket': 'A' } }, async () => 'A');
  await cache.get({ url: '/', headers: { 'x-bucket': 'B' } }, async () => 'B');
  await cache.get({ url: '/', headers: { 'x-bucket': 'B' } }, async () => 'B');
  await cache.get({ url: '/', headers: { 'x-bucket': 'C' } }, async () => 'C');

  const s = cache.stats();
  assert.equal(s.totalKeys, 3);
  assert.equal(s.effectiveKeys, 2);
  assert.equal(s.keyRatio, effectiveKeyRatio(s.effectiveKeys, s.totalKeys));
  assert.equal(s.keyRatio, 2 / 3);
});

test('维度边界：内容随语言和设备变化，不随用户标识变化', () => {
  assert.equal(
    renderHome({ language: 'zh-CN', device: 'desktop', userId: 'u-1' }),
    renderHome({ language: 'zh-CN', device: 'desktop', userId: 'u-999' }),
  );

  const fieldOf = { 'accept-language': 'language', 'x-device-type': 'device', 'x-user-id': 'userId' };
  const probe = (name, value) => renderHome({
    language: 'zh-CN',
    device: 'desktop',
    userId: 'u-base',
    [fieldOf[name]]: value,
  });
  const audit = auditDimensions(
    ['Accept-Language', 'X-Device-Type', 'X-User-Id'],
    probe,
    {
      'accept-language': ['zh-CN', 'en-US'],
      'x-device-type': ['mobile', 'desktop'],
      'x-user-id': ['u-1', 'u-2', 'u-3'],
    },
  );
  assert.deepEqual(
    audit.map((item) => [item.header, item.changesContent]),
    [
      ['accept-language', true],
      ['x-device-type', true],
      ['x-user-id', false],
    ],
  );
  const declared = formatVary(contentDimensions(audit));
  assert.equal(declared, APP_DIMS.join(', '));
});

test('过度维度：加入用户标识后命中率接近零，移除后恢复，降幅超两成触发复查', async () => {
  const traffic = sparseTraffic(60);

  const good = await runTraffic(APP_VARY, traffic);
  assert.equal(good.totalKeys, 4);
  assert.equal(good.effectiveKeys, 4);
  assert.equal(good.keyRatio, 1);
  assert.equal(good.hits, 56);
  assert.equal(good.hitRate, 56 / 60);

  const bad = await runTraffic(`${APP_VARY}, X-User-Id`, traffic);
  assert.equal(bad.totalKeys, 60);
  assert.equal(bad.effectiveKeys, 0);
  assert.equal(bad.keyRatio, 0);
  assert.equal(bad.hitRate, 0);
  assert.equal(bad.loads, 60);

  // 过度维度下内容仍然正确，只是每个用户一个键、没有复用
  const overCache = createVaryCache({ vary: `${APP_VARY}, X-User-Id` });
  const user = traffic[0];
  const body = await overCache.get(
    homeRequest(user.language, user.device, { 'X-User-Id': user.userId }),
    async () => renderHome({ language: user.language, device: user.device, userId: user.userId }),
  );
  assert.equal(body, renderHome({ language: user.language, device: user.device, userId: user.userId }));

  const reviewByRequestHitRate = evaluateDimensionChange({
    baselineRatio: good.hitRate,
    currentRatio: bad.hitRate,
  });
  assert.equal(reviewByRequestHitRate.reviewRequired, true);
  assert.ok(reviewByRequestHitRate.drop > 0.2);

  const reviewByKeyRatio = evaluateDimensionChange({
    baselineRatio: good.keyRatio,
    currentRatio: bad.keyRatio,
  });
  assert.equal(reviewByKeyRatio.reviewRequired, true);
  assert.equal(reviewByKeyRatio.drop, 1);

  // 把用户标识移出维度，同一份流量的命中率恢复
  const recovered = await runTraffic(APP_VARY, traffic);
  assert.equal(recovered.hitRate, good.hitRate);
  assert.equal(recovered.keyRatio, 1);
  assert.equal(recovered.totalKeys, 4);
});

test('网关双声明漂移：旧维度表在边缘重新串设备内容，收敛为应用声明透传后隔离', async () => {
  // 应用声明两个维度；网关旧配置只抄了语言，两处不一致
  const drift = declarationDrift(APP_VARY, 'Accept-Language');
  assert.equal(drift.consistent, false);
  assert.deepEqual(drift.missingAtGateway, ['x-device-type']);

  // 网关按自己的旧表建键：同语言、不同设备共用一个键，移动用户拿到桌面版
  const legacyEdge = createVaryCache({ vary: 'Accept-Language' });
  await legacyEdge.get(
    homeRequest('en-US', 'desktop'),
    async () => renderHome({ language: 'en-US', device: 'desktop' }),
  );
  const contaminated = await legacyEdge.get(
    homeRequest('en-US', 'mobile'),
    async () => renderHome({ language: 'en-US', device: 'mobile' }),
  );
  assert.match(contaminated, /layout-desktop/);
  assert.doesNotMatch(contaminated, /layout-mobile/);

  // 收敛：网关只采用应用声明并透传 Vary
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

  const enMobile = await gateway.handle(homeRequest('en-US', 'mobile'));
  const enDesktop = await gateway.handle(homeRequest('en-US', 'desktop'));
  const enMobileRepeat = await gateway.handle(homeRequest('en-US', 'mobile'));
  assert.equal(enMobile.cacheStatus, 'MISS');
  assert.equal(enDesktop.cacheStatus, 'MISS');
  assert.equal(enMobileRepeat.cacheStatus, 'HIT');
  assert.match(enMobile.body, /layout-mobile/);
  assert.match(enDesktop.body, /layout-desktop/);
  assert.match(enMobileRepeat.body, /layout-mobile/);
  assert.equal(enMobileRepeat.headers.Vary, APP_VARY);

  assert.equal(gateway.checkDeclaration(APP_VARY).consistent, true);
  assert.equal(gateway.checkDeclaration('Accept-Language').consistent, false);
  const extraDrift = gateway.checkDeclaration(`${APP_VARY}, X-User-Id`);
  assert.deepEqual(extraDrift.extraAtGateway, ['x-user-id']);
});

test('反例：把所有请求头都塞进维度，每个请求一个缓存键', async () => {
  const allHeaders = [
    'accept',
    'accept-language',
    'accept-encoding',
    'user-agent',
    'x-device-type',
    'x-request-id',
    'x-user-id',
    'authorization',
    'cookie',
    'connection',
  ];
  const cache = createVaryCache({ vary: allHeaders });
  const baseHeaders = (i) => ({
    accept: 'text/html',
    'accept-language': 'zh-CN',
    'accept-encoding': 'gzip, deflate',
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)',
    'x-device-type': 'desktop',
    'x-request-id': `req-${i}`,
    'x-user-id': `u-${i}`,
    authorization: `Bearer token-${i}`,
    cookie: `session=session-${i}`,
    connection: 'keep-alive',
  });

  const bodies = [];
  for (let i = 0; i < 20; i += 1) {
    bodies.push(await cache.get(
      { url: '/', headers: baseHeaders(i) },
      async () => renderHome({ language: 'zh-CN', device: 'desktop' }),
    ));
  }

  const s = cache.stats();
  assert.equal(s.requests, 20);
  assert.equal(s.totalKeys, 20);
  assert.equal(s.hits, 0);
  assert.equal(s.keyRatio, 0);
  assert.notEqual(
    cache.keyFor({ url: '/', headers: baseHeaders(0) }),
    cache.keyFor({ url: '/', headers: baseHeaders(1) }),
  );
  // 内容对所有请求完全相同：键被无关头和身份头切碎，缓存等于没有
  const expected = renderHome({ language: 'zh-CN', device: 'desktop' });
  assert.ok(bodies.every((body) => body === expected));
});
