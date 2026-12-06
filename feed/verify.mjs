// 比价站缺货事故修复：硬断言验收脚本（不依赖测试框架）。
// 运行：node feed/verify.mjs   （仓库根或 feed 目录均可）
// 全部检查通过 -> 写 feed/verification-results.json 并以 0 退出；任一失败 -> 退出码 1。
//
// 题面盯住的三条误差门（均 ≤ 20%）：
//   1) paginationErrorRate        游标遍历在写入漂移下相对真值的遗漏+重复率；
//   2) cursorInvalidationErrorRate 有效/失效/畸形游标的分类错误率；
//   3) totalEstimateErrorRate     表统计密度估算总数相对精确 COUNT 的最大相对误差。
// 另有硬条件：同一遍历重放两次商品集合（且顺序）一致。

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

import { makeProducts, createProductStore } from './src/products.mjs';
import {
  runOffsetCrawl,
  runCursorCrawl,
  replayCursorTwice,
  silentResumeByGreaterKey,
  traversalErrorRate,
} from './src/drift.mjs';
import { chooseStrategy, standardDriftScript, implementationCost, ACCEPTABLE_ERROR } from './src/strategy.mjs';
import { relativeError, estimateTotalFromDensity } from './src/stats-total.mjs';
import { createFeedAPI, traverseFeed, FeedCursorError } from './src/api.mjs';
import { createSourceRateLimiter } from '../ratelimit/src/source-ratelimit.mjs';
import { encodePageCursor } from '../pagination/src/pagination.mjs';
import { stripSessionParams, canonicalPublicUrl } from '../link/src/link.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const checks = [];
const metrics = { guard: ACCEPTABLE_ERROR, guards: {} };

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
  console.log('比价站商品抓取事故修复验证（游标分页 + 失效识别 + 统计估算总数 + 来源限流 + 链接净化）');

  // 1. 事故机理最小复现：第一页后前插一个商品，offset 第二页重复并跳过
  await check('事故复现：offset 第一页后前插，第二页起点后移导致重复/跳过', () => {
    const initial = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, createdAt: 1000 + i * 1000 }));
    const page1Ids = initial.slice(0, 10).map((p) => p.id);
    const grown = [{ id: 0, createdAt: 500 }, ...initial];
    const page2Ids = grown.slice(10, 20).map((p) => p.id);
    assert.deepEqual(page2Ids, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    assert.ok(page2Ids.includes(page1Ids[9])); // id10 重复
    assert.ok(!page2Ids.includes(20));          // id20 被跳过
    assert.ok(!page1Ids.includes(0));          // 前插的 id0 永远抓不到
    metrics.incident = { page1Last: page1Ids[9], driftedPage2First: page2Ids[0], skipped: 20, insertedMissed: 0 };
    return metrics.incident;
  });

  // 2. 标准漂移剧本：两条路线各跑一次，量化完整性
  const script = standardDriftScript();
  const offset = runOffsetCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });
  const cursor = runCursorCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });
  const offsetErr = traversalErrorRate(offset);
  const cursorErr = traversalErrorRate(cursor);
  metrics.drift = {
    truthCount: offset.finalCount,
    offset: { missing: offset.missingCount, duplicates: offset.duplicateCount, missingRate: +offset.missingRate.toFixed(4), errorRate: +offsetErr.toFixed(4) },
    cursor: { missing: cursor.missingCount, duplicates: cursor.duplicateCount, missingRate: +cursor.missingRate.toFixed(4), errorRate: +cursorErr.toFixed(4) },
  };

  await check('旧 offset 链路在高并发写入漂移下误差超过两成门（事故基线）', () => {
    assert.ok(offset.missingCount > 0 && offset.duplicateCount > 0);
    assert.ok(offsetErr > ACCEPTABLE_ERROR, `offset errorRate=${offsetErr}`);
    return metrics.drift.offset;
  });

  await check('修复后游标链路在同一剧本下零遗漏零重复（分页方式误差门）', () => {
    assert.equal(cursor.ok, true);
    assert.equal(cursor.missingCount, 0);
    assert.equal(cursor.duplicateCount, 0);
    assert.equal(cursor.uniqueCount, cursor.finalCount);
    metrics.guards.paginationErrorRate = cursorErr;
    assert.ok(cursorErr <= ACCEPTABLE_ERROR);
    return { paginationErrorRate: cursorErr, truth: cursor.finalCount };
  });

  // 3. 重放一致性：同一遍历重放两次，集合与顺序相同
  await check('重放一致性：同一快照遍历两次，id 序列与商品集合完全相同', () => {
    const rows = makeProducts(300, { tieEvery: 17 });
    const replay = replayCursorTwice(rows, { pageSize: 37 });
    assert.equal(replay.sameSequence, true);
    assert.equal(replay.sameSet, true);
    assert.equal(replay.first.uniqueCount, 300);
    return { sameSequence: replay.sameSequence, sameSet: replay.sameSet, count: 300 };
  });

  // 4. 游标失效识别电池：有效 / 键不存在 / 畸形 / 空游标
  await check('游标失效识别：键找不到 -> CURSOR_INVALID(410)，不静默从头', () => {
    const store = createProductStore(makeProducts(40));
    const api = createFeedAPI({ store });
    const good = api.list({ limit: 10 });
    store.changeSortKey(10, [9_999_999_999_999, 10]); // 锚点 id10（good 末条）的键被业务变更改写
    let caught = null;
    try { api.list({ cursor: good.nextCursor, limit: 10 }); }
    catch (e) { caught = e; }
    assert.ok(caught instanceof FeedCursorError);
    assert.equal(caught.code, 'CURSOR_INVALID');
    assert.equal(caught.status, 410);
    // 旧静默写法对照：无信号继续
    const silent = silentResumeByGreaterKey(store.snapshot(), good.nextCursor);
    assert.equal(silent.anchorExists, false);
    assert.ok(Array.isArray(silent.resumedIds));
    metrics.invalidation = { detected: true, silentContrast: { anchorExists: false } };
    return { code: caught.code, status: caught.status };
  });

  await check('游标分类电池：5 个探针分类错误率为 0（失效门 ≤ 20%）', () => {
    const store = createProductStore(makeProducts(40));
    const api = createFeedAPI({ store });
    const good = api.list({ limit: 10 });
    const probes = [
      { cursor: good.nextCursor, expect: 'ok' },
      { cursor: encodePageCursor([1, 999999]), expect: 'invalid' },
      { cursor: encodePageCursor([1_765_000_000_000 + 9 * 1000, 10]), expect: 'ok' },
      { cursor: 'not-a-cursor', expect: 'malformed' },
      { cursor: null, expect: 'ok' },
    ];
    let misclassified = 0;
    for (const p of probes) {
      try {
        const page = api.list({ cursor: p.cursor, limit: 10 });
        if (p.expect !== 'ok' || !page.ok) misclassified += 1;
      } catch (e) {
        if (p.expect === 'invalid' && e.code !== 'CURSOR_INVALID') misclassified += 1;
        else if (p.expect === 'malformed' && e.code !== 'CURSOR_MALFORMED') misclassified += 1;
        else if (p.expect === 'ok') misclassified += 1;
      }
    }
    const rate = misclassified / probes.length;
    metrics.guards.cursorInvalidationErrorRate = rate;
    assert.ok(rate <= ACCEPTABLE_ERROR, `invalidation error rate=${rate}`);
    return { probes: probes.length, misclassified, errorRate: rate };
  });

  await check('稳定性：只改业务字段（价格/库存/名称）排序键不变，旧游标继续有效', () => {
    const store = createProductStore(makeProducts(20));
    const api = createFeedAPI({ store });
    const q1 = api.list({ limit: 5 });
    store.update(5, { price: 0.01, stock: 0, name: '调价改名' });
    const q2 = api.list({ cursor: q1.nextCursor, limit: 5 });
    assert.equal(q2.ok, true);
    assert.deepEqual(q2.items.map((p) => p.id), [6, 7, 8, 9, 10]);
    return { afterBusinessUpdate: 'cursor-still-valid' };
  });

  // 5. 近似总数：多组表统计夹具，最大相对误差 ≤ 20%，且全程标注估算来源
  await check('总数来源：表统计密度估算相对精确 COUNT 的误差全部 ≤ 两成且标记 estimated', () => {
    const sizes = [128, 300, 1000, 5000, 12345];
    let maxErr = 0;
    const rowsOut = [];
    for (const n of sizes) {
      const store = createProductStore(makeProducts(n), { statsOptions: { blockSize: 64, sampleRatio: 0.25, seed: 20261207 } });
      store.refreshStats();
      const est = store.totalEstimate();
      assert.equal(est.estimated, true);
      assert.match(est.source, /^table_stats/);
      const err = relativeError(est.total, n);
      maxErr = Math.max(maxErr, err);
      rowsOut.push({ n, estimate: est.total, density: est.density, sampledBlocks: est.sampledBlocks, error: +err.toFixed(4) });
      assert.ok(err <= ACCEPTABLE_ERROR, `n=${n} est=${est.total} err=${err}`);
      // API 响应同样带估算标记
      const body = createFeedAPI({ store }).list({ limit: 20 });
      assert.equal(body.totalEstimated, true);
      assert.equal(body.totalSource, est.source);
    }
    metrics.guards.totalEstimateErrorRate = Number(maxErr.toFixed(4));
    metrics.totalEstimate = rowsOut;
    return { maxRelativeError: +maxErr.toFixed(4), fixtures: rowsOut.length };
  });

  await check('密度公式：ρ=采样块平均行数，T̂=ρ×总块数', () => {
    const stats = { kind: 'block_density', totalBlocks: 10, sampledBlocks: [{ rows: 60 }, { rows: 64 }, { rows: 56 }] };
    const est = estimateTotalFromDensity(stats);
    assert.equal(est.density, 60);
    assert.equal(est.total, 600);
    return est;
  });

  // 6. 按来源限流：50 并发同来源 -> 恰好 5 放行；DB 查询只有 5 次；来源隔离 + IP 兜底
  await check('限流：按来源分桶，高并发爬虫被压到配额内，数据库不被打满', async () => {
    const store = createProductStore(makeProducts(200));
    const limiter = createSourceRateLimiter({ limit: 5, windowMs: 60_000 });
    const api = createFeedAPI({ store, limiter });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      api.handle({ method: 'GET', url: `/products?limit=5&_=${i}`, headers: { 'x-source-id': 'price-compare' } })));
    const allowed = results.filter((r) => r.status === 200).length;
    const denied = results.filter((r) => r.status === 429).length;
    assert.equal(allowed, 5);
    assert.equal(denied, 45);
    assert.equal(store.statsMetrics().pageQueries, 5);
    // 别的来源不受影响
    const partner = await api.handle({ method: 'GET', url: '/products', headers: { 'x-source-id': 'partner-b' } });
    assert.equal(partner.status, 200);
    // 无标识按 IP 兜底，第 6 次被拒
    const ips = [];
    for (let i = 0; i < 6; i += 1) ips.push(await api.handle({ method: 'GET', url: '/products', headers: {}, ip: '203.0.113.9' }));
    assert.equal(ips.slice(0, 5).every((r) => r.status === 200), true);
    assert.equal(ips[5].status, 429);
    assert.equal(ips[5].body.identifiedBy, 'ip');
    metrics.ratelimit = { concurrent: 50, allowed, denied, dbPageQueries: store.statsMetrics().pageQueries };
    return metrics.ratelimit;
  });

  // 7. 链接净化：会话参数（查询串 + 路径矩阵段）全部移除，业务/游标参数保留
  await check('链接：首页与分页链接剥离会话参数，比价站不再把会话串当路径', () => {
    const q = stripSessionParams('/products/88;jsessionid=z9?sid=secret&cursor=cur1&limit=20');
    assert.equal(q.pathname, '/products/88');
    assert.ok(q.url.includes('cursor=cur1') && q.url.includes('limit=20'));
    assert.ok(!/jsessionid|sid=/i.test(q.url));
    const clean = canonicalPublicUrl('https://shop.example/products', { limit: 20, cursor: 'tok', sid: 'x', sessionId: 'y', category: '数码' });
    assert.ok(clean.includes('cursor=tok') && clean.includes('category='));
    assert.ok(!/sid|session/i.test(clean));
    return { sample: q.url };
  });

  await check('API 首页响应：带会话上下文生成的 links 全部干净', async () => {
    const api = createFeedAPI({ store: createProductStore(makeProducts(10)), linkBase: 'https://shop.example' });
    const home = await api.handle({ method: 'GET', url: '/?JSESSIONID=AAA&sid=BBB', headers: {} });
    assert.equal(home.status, 200);
    const json = JSON.stringify(home.body.links);
    assert.ok(!/jsessionid/i.test(json) && !/[?&]sid=/i.test(json));
    assert.equal(home.body.removedSessionParams.length, 2);
    return { removed: home.body.removedSessionParams.map((p) => p.key) };
  });

  // 8. 端到端：修复后的抓取任务完整同步（含同时间戳批次），无失效无重启
  await check('端到端：遍历器经 API 完整同步 200 商品，无失效游标、无静默重启', async () => {
    const store = createProductStore(makeProducts(200, { tieEvery: 10 }), { statsOptions: { seed: 3 } });
    const api = createFeedAPI({ store, limiter: createSourceRateLimiter({ limit: 100000, windowMs: 60_000 }) });
    const run = await traverseFeed(api, { mode: 'fail' });
    assert.equal(run.invalid.length, 0);
    assert.equal(run.restarts, 0);
    assert.equal(run.ids.length, 200);
    assert.equal(run.uniqueIds.length, 200);
    // 服务端总数估算仍在两成内
    const body = api.list({ limit: 20 });
    const err = relativeError(body.total, 200);
    assert.ok(err <= ACCEPTABLE_ERROR, `total=${body.total} err=${err}`);
    metrics.e2e = { synced: run.uniqueIds.length, invalid: run.invalid.length, restarts: run.restarts, estimatedTotal: body.total, totalError: +err.toFixed(4) };
    return metrics.e2e;
  });

  // 9. 取舍决策：两条路线各算成本与完整性，选择 cursor
  await check('取舍：offset/cursor 各算实现成本与完整性，按指标选择 cursor', () => {
    const decision = chooseStrategy(script);
    const costOffset = implementationCost('offset');
    const costCursor = implementationCost('cursor');
    assert.equal(decision.choice, 'cursor');
    assert.ok(costCursor.score > costOffset.score, '游标实现成本应更高');
    assert.equal(decision.completeness.cursor.errorRate, 0);
    assert.ok(decision.completeness.offset.errorRate > ACCEPTABLE_ERROR);
    metrics.decision = {
      choice: decision.choice,
      costs: { offset: costOffset.score, cursor: costCursor.score },
      completeness: decision.completeness,
      counterexample: decision.counterexample,
    };
    return { choice: decision.choice, costScore: metrics.decision.costs };
  });

  // 汇总三条误差门
  const guardEntries = Object.entries(metrics.guards);
  const allGuardsPass = guardEntries.every(([, v]) => v <= ACCEPTABLE_ERROR);
  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  const report = {
    generatedAt: new Date().toISOString(),
    module: 'feed',
    scenario: 'price-comparison crawler saw half products out-of-stock: offset pagination drift, unstable cursor, missing total, no source rate-limit, session params in links',
    totalChecks: checks.length,
    passed,
    failed,
    guardThreshold: ACCEPTABLE_ERROR,
    guards: metrics.guards,
    allGuardsWithin20Pct: allGuardsPass,
    replayDeterminism: checks.some((c) => c.name.includes('重放一致性') && c.ok),
    metrics,
    checks,
  };
  writeFileSync(join(HERE, 'verification-results.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n验证结果：${passed}/${checks.length} 通过；三条误差门 =`, JSON.stringify(metrics.guards),
    `；全部 ≤ 20%: ${allGuardsPass}`);
  console.log('结构化结果已写入 feed/verification-results.json');
  if (failed > 0 || !allGuardsPass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('verify 运行失败：', err);
  process.exit(1);
});
