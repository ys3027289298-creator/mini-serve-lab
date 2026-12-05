
// 发版缓存三结论的自检：缓存头策略 / 指纹粒度与选型 / 发布顺序与重放确定性。
// 基线 static.test.mjs 的 15 条原样保留，这里是新增覆盖。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  LONG_CACHE_MAX_AGE_SECONDS,
  FINGERPRINT_HEX_LENGTH,
  withinTolerance,
  hasContentFingerprint,
  cachePolicy,
  cacheHeaders,
  worstCaseStaleLagSeconds,
  contentFingerprint,
  contentDigest,
  withContentFingerprint,
  parseFingerprintedName,
  birthdayCollisionProbability,
  requiredHexLength,
  scoreVersionStrategies,
  chooseVersionStrategy,
  buildReleaseManifest,
  buildReleasePlan,
  createDeployStore,
  publishRelease,
  observeVisibleVersion,
  replayDeployment,
  replayDeploymentTwice,
  extractReferences,
  notModified,
} from '../src/static.mjs';

// 确定性伪随机（仅测试用，种子与任务库 UID 70063 同源）
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRelease(id, version, assetTexts) {
  return buildReleaseManifest({
    releaseId: id,
    assets: assetTexts.map(([logicalPath, content, kind]) => ({ logicalPath, content: `${version}:${content}`, kind })),
  });
}

// ========== 结论一：缓存头策略 ==========

test('C1 含指纹资源长缓存一年且 immutable', () => {
  const p = cachePolicy({ name: 'assets/app.a1b2c3d4.js' });
  assert.equal(p.fingerprinted, true);
  assert.equal(p.maxAgeSeconds, 31536000);
  assert.equal(p.cacheControl, 'public, max-age=31536000, immutable');
  assert.equal(p.revalidateEveryUse, false);
  assert.equal(LONG_CACHE_MAX_AGE_SECONDS, 365 * 86400);
});

test('C1 入口页面地址不变：max-age=0 每次协商', () => {
  const p = cachePolicy({ name: 'index.html' });
  assert.equal(p.fingerprinted, false);
  assert.equal(p.maxAgeSeconds, 0);
  assert.equal(p.cacheControl, 'public, max-age=0, must-revalidate');
  assert.equal(p.revalidateEveryUse, true);
  assert.equal(worstCaseStaleLagSeconds(p), 0);
});

test('C1 显式 hashed 标记优先于文件名判断', () => {
  assert.equal(cachePolicy({ hashed: true, name: 'odd-name.js' }).fingerprinted, true);
  assert.equal(cachePolicy({ hashed: false, name: 'app.a1b2c3d4.js' }).fingerprinted, false);
});

test('C1 指纹文件名识别覆盖三种分隔符与多级后缀', () => {
  for (const name of [
    'app.a1b2c3d4.js',
    'app-a1b2c3d4.js',
    'vendor_ab12cd34ef.css',
    'assets/runtime.0123456789abcdef.js',
    'app.a1b2c3d4.js.map',
    'x/y.z-9f8e7d6c.png',
  ]) assert.equal(hasContentFingerprint(name), true, name);
  for (const name of ['index.html', 'app.js', 'styles.css', 'jquery-3.6.0.min.js', 'a1b2c3d4', 'README.md']) {
    assert.equal(hasContentFingerprint(name), false, name);
  }
});

test('C1 两成容差自检', () => {
  assert.equal(withinTolerance(31536000, 31536000), true);
  assert.equal(withinTolerance(300, 300), true);
  assert.equal(withinTolerance(330, 300, 0.2), true); // +10%
  assert.equal(withinTolerance(240, 300, 0.2), true); // -20%
  assert.equal(withinTolerance(361, 300, 0.2), false);
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(1, 0), false);
});

test('C1 基线 cacheHeaders 行为不变并带 age', () => {
  const h1 = cacheHeaders({ hashed: true });
  assert.equal(h1['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal('age' in h1, false);
  const h2 = cacheHeaders({ mtime: 0 }, { now: () => 1_700_000_000_000 });
  assert.ok(h2['cache-control'].includes('must-revalidate'));
  assert.equal(h2.age, Math.floor((1_700_000_000_000 - 0) / 1000));
});

test('C1 事故对照：入口误设长缓存的最坏滞后是整个有效期', () => {
  const wrong = cachePolicy({ hashed: true, name: 'index.html' }); // 把入口也当长缓存
  assert.equal(worstCaseStaleLagSeconds(wrong), 31536000);
  const fixed = cachePolicy({ name: 'index.html' });
  assert.equal(worstCaseStaleLagSeconds(fixed), 0);
});

// ========== 结论二：指纹粒度与做法选型 ==========

test('C2 指纹是内容的确定性前缀，内容变指纹变', () => {
  const a = contentFingerprint('console.log(1)');
  const b = contentFingerprint('console.log(2)');
  assert.equal(a.length, FINGERPRINT_HEX_LENGTH);
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(contentFingerprint('console.log(1)'), a);
  assert.notEqual(a, b);
  assert.equal(contentDigest('x').length, 64);
});

test('C2 指纹文件名插入与反解往返', () => {
  const named = withContentFingerprint('assets/app.js', 'a1b2c3d4');
  assert.equal(named, 'assets/app.a1b2c3d4.js');
  const parsed = parseFingerprintedName(named);
  assert.deepEqual(parsed, { fingerprinted: true, base: 'assets/app', fingerprint: 'a1b2c3d4', suffix: '.js' });
  assert.equal(parseFingerprintedName('index.html').fingerprinted, false);
});

test('C2 粒度反推：N=8、碰撞上限 1e-8 时 8 个十六进制字符恰好达标', () => {
  const L = requiredHexLength({ assetCount: 8, maxCollisionProbability: 1e-8 });
  assert.equal(L, 8);
  const p8 = birthdayCollisionProbability(8, 8 * 4);
  assert.ok(p8 < 1e-8, `p=${p8}`);
  assert.ok(birthdayCollisionProbability(8, 32) < birthdayCollisionProbability(8, 24));
  assert.ok(birthdayCollisionProbability(200, 32) > birthdayCollisionProbability(8, 32));
});

test('C2 碰撞曲线随粒度下降、随文件数上升', () => {
  const curve = [6, 8, 10, 12, 16].map((L) => birthdayCollisionProbability(40, L * 4));
  for (let i = 1; i < curve.length; i += 1) assert.ok(curve[i] < curve[i - 1]);
  assert.ok(curve[1] < 2e-6); // 40 个文件、32 bit 前缀：碰撞约 9e-7 量级
});

test('C2 两方案按成本/兼容性排序，默认权重选文件名指纹', () => {
  const decision = chooseVersionStrategy();
  assert.equal(decision.chosen, 'filename-fingerprint');
  assert.deepEqual(decision.ranking.map((r) => r.id), ['filename-fingerprint', 'query-version']);
  const fp = decision.ranking[0];
  const qv = decision.ranking[1];
  assert.ok(fp.weightedScore > qv.weightedScore);
  assert.equal(fp.proxyCompatibility, 5);
  assert.equal(qv.buildChangeEffort, 2); // 查询串更省改造
  // 只看改造成本时查询串方案更优——取舍是真实的，不是单方面碾压
  const costOnly = chooseVersionStrategy(undefined, { cost: 1, compatibility: 0 });
  assert.equal(costOnly.chosen, 'query-version');
});

// ========== 结论三：发布顺序与重放 ==========

test('C3 清单构建确定性：同输入两次产出同一指纹与入口', () => {
  const assets = [
    ['assets/app.js', 'app code', 'js'],
    ['assets/styles.css', 'body{}', 'css'],
  ];
  const m1 = makeRelease('rel-1', 'v1', assets);
  const m2 = makeRelease('rel-1', 'v1', assets);
  assert.deepEqual(m2, m1);
  assert.equal(m1.assets[0].url, 'assets/app.' + m1.assets[0].fingerprint + '.js');
  assert.ok(m1.entryContent.includes(m1.assets[0].url));
  assert.ok(m1.entryContent.includes(m1.assets[1].url));
  assert.deepEqual(extractReferences(m1.entryContent).map((r) => r.kind), ['css', 'js']);
  // 内容变 -> 指纹 URL 与入口摘要都变
  const m3 = makeRelease('rel-2', 'v2', assets);
  assert.notEqual(m3.assets[0].url, m1.assets[0].url);
  assert.notEqual(m3.entryDigest, m1.entryDigest);
});

test('C3 正确顺序：资源在前入口最后，入口步序号等于总步数', () => {
  const rel = makeRelease('r', 'v', [['a.js', 'a', 'js'], ['b.css', 'b', 'css']]);
  const plan = buildReleasePlan(rel, { order: 'assets-first' });
  assert.equal(plan.totalSteps, 3);
  assert.equal(plan.assetCount, 2);
  assert.equal(plan.entrySeq, 3);
  assert.equal(plan.entryIsLast, true);
  assert.equal(plan.steps[2].kind, 'entry');
  const buggy = buildReleasePlan(rel, { order: 'entry-first' });
  assert.equal(buggy.entrySeq, 1);
  assert.equal(buggy.steps[0].kind, 'entry');
});

test('C3 正确顺序重放两次：可见版本完全一致且全程无白屏', () => {
  const previous = makeRelease('rel-1', 'old', [['app.js', 'old-app', 'js'], ['styles.css', 'old-css', 'css']]);
  const next = makeRelease('rel-2', 'new', [['app.js', 'new-app', 'js'], ['styles.css', 'new-css', 'css']]);
  const scenario = { previous, next, order: 'assets-first' };
  const twice = replayDeploymentTwice(scenario);
  assert.equal(twice.identical, true);
  assert.equal(twice.run1.finalStatus, 'rendered');
  assert.equal(twice.run1.whiteScreenPoints.length, 0);
  // 部署窗口里入口始终是旧版（旧指纹资源保留），直到最后一步才切新版
  const seq = twice.run1.versionSequence;
  assert.equal(seq[0], twice.run1.beforeVersion);
  assert.equal(seq[1], twice.run1.beforeVersion); // 第一个资源上传后入口未换
  assert.notEqual(seq[seq.length - 1], twice.run1.beforeVersion);
  assert.equal(seq[seq.length - 1], twice.finalVisibleVersion);
});

test('C3 事故顺序：入口先传会出现白屏步点，补齐资源后恢复', () => {
  const previous = makeRelease('rel-1', 'old', [['app.js', 'old-app', 'js'], ['vendor.js', 'old-vendor', 'js']]);
  const next = makeRelease('rel-2', 'new', [['app.js', 'new-app', 'js'], ['vendor.js', 'new-vendor', 'js']]);
  const run = replayDeployment({ previous, next, order: 'entry-first' });
  assert.ok(run.whiteScreenPoints.length > 0);
  // 入口刚换上（第 1 步）时新脚本一个都还没传
  assert.equal(run.observations[1].status, 'white-screen');
  assert.ok(run.observations[1].missingJs.length === 2);
  assert.equal(run.finalStatus, 'rendered');
  assert.equal(run.finalVersion, replayDeployment({ previous, next, order: 'entry-first' }).finalVersion);
});

test('C3 无旧版本播种时先传入口直接 no-entry/白屏语义正确', () => {
  const next = makeRelease('r', 'v', [['app.js', 'x', 'js']]);
  const run = replayDeployment({ next, order: 'entry-first' });
  assert.equal(run.observations[0].status, 'no-entry');
  assert.equal(run.observations[1].status, 'white-screen');
});

test('C3 200 组种子随机发版：重放两次一致，正确顺序零白屏', () => {
  const rng = mulberry32(70063);
  for (let i = 0; i < 200; i += 1) {
    const n = 1 + Math.floor(rng() * 6);
    const assets = Array.from({ length: n }, (_, k) => {
      const isCss = k > 0 && rng() < 0.3; // 第一个资源固定是 JS：白屏由脚本缺失触发
      const body = Array.from({ length: 1 + Math.floor(rng() * 20) }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rng() * 36)]).join('');
      return [`chunk-${k}.${isCss ? 'css' : 'js'}`, body, isCss ? 'css' : 'js'];
    });
    const prev = buildReleaseManifest({
      releaseId: `p-${i}`,
      assets: assets.map(([logicalPath, body, kind]) => ({ logicalPath, content: `old-${i}-${body}`, kind })),
    });
    const next = buildReleaseManifest({
      releaseId: `n-${i}`,
      assets: assets.map(([logicalPath, body, kind]) => ({ logicalPath, content: `new-${i}-${body}`, kind })),
    });
    const scenario = { previous: prev, next, order: 'assets-first' };
    const r1 = replayDeployment(scenario);
    const r2 = replayDeployment(scenario);
    assert.equal(JSON.stringify(r1), JSON.stringify(r2), `fuzz #${i} replay mismatch`);
    assert.equal(r1.whiteScreenPoints.length, 0, `fuzz #${i} safe order had white screen`);
    assert.equal(r1.finalStatus, 'rendered', `fuzz #${i} final not rendered`);
    // 事故顺序在同一场景下必须暴露白屏窗口（至少入口后第一步）
    const buggy = replayDeployment({ previous: prev, next, order: 'entry-first' });
    assert.ok(buggy.whiteScreenPoints.length > 0, `fuzz #${i} buggy order should white-screen`);
  }
});

// ========== 真实 HTTP：缓存头、304、404 与两轮重放快照 ==========

test('HTTP 层：策略头落响应、条件请求 304、缺失资源 404', async () => {
  const store = createDeployStore();
  const rel = buildReleaseManifest({
    releaseId: 'http-r',
    assets: [['assets/app.js', 'http app body', 'js'], ['assets/a.css', 'http css', 'css']],
  });
  publishRelease(store, rel);

  const server = http.createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '') || 'index.html';
    const file = store.get(path);
    if (!file) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('missing'); return; }
    const policy = cachePolicy({ name: path, hashed: file.hashed });
    const headers = { 'cache-control': policy.cacheControl, etag: file.etag };
    if (req.headers['if-none-match'] && notModified(req.headers['if-none-match'], file.etag)) {
      res.writeHead(304, headers); res.end(); return;
    }
    res.writeHead(200, { ...headers, 'content-type': path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(file.content);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const entry = await get('/index.html');
    assert.equal(entry.status, 200);
    assert.ok(entry.headers['cache-control'].includes('max-age=0'));
    assert.ok(entry.headers['cache-control'].includes('must-revalidate'));
    const assetUrl = '/' + rel.assets[0].url;
    const asset = await get(assetUrl);
    assert.equal(asset.status, 200);
    assert.ok(asset.headers['cache-control'].includes('max-age=31536000'));
    assert.ok(asset.headers['cache-control'].includes('immutable'));
    const reval = await get(assetUrl, { 'if-none-match': asset.headers.etag });
    assert.equal(reval.status, 304);
    const missing = await get('/assets/does-not-exist.a1b2c3d4.js');
    assert.equal(missing.status, 404);

    // 同一发布状态的两轮 HTTP 可见版本快照一致
    const snapshot = async () => {
      const e = await get('/index.html');
      const refs = extractReferences(e.body);
      const parts = [];
      for (const ref of refs) {
        const r = await get('/' + ref.url);
        parts.push(`${ref.url}:${r.status}:${r.headers.etag ?? ''}`);
      }
      return { entryEtag: e.headers.etag, parts };
    };
    const s1 = await snapshot();
    const s2 = await snapshot();
    assert.deepEqual(s2, s1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
