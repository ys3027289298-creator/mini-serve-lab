// 比价站缺货事故：端到端验收测试。
// 覆盖题面的五条修复与四条盯住指标：
//   1. offset 在写入漂移下重复/遗漏（复现事故机理）；
//   2. 复合稳定键游标：不遗漏、不重复；
//   3. 游标失效可识别（键找不到 -> CURSOR_INVALID），不静默从头；
//   4. 近似总数来自表统计密度且标注 estimated，误差 ≤ 20%；
//   5. 按来源限流（头标识优先，IP 兜底，来源隔离）；
//   6. 首页/链接剥离会话参数；
//   7. offset vs cursor 成本/完整性对照，选择 cursor；
//   8. 同一次遍历重放两次商品集合一致。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeProducts, makeInsertedProduct, createProductStore } from '../src/products.mjs';
import {
  runOffsetCrawl,
  runCursorCrawl,
  replayCursorTwice,
  silentResumeByGreaterKey,
  traversalErrorRate,
} from '../src/drift.mjs';
import { chooseStrategy, standardDriftScript, ACCEPTABLE_ERROR } from '../src/strategy.mjs';
import { estimateTotalFromDensity, relativeError } from '../src/stats-total.mjs';
import { createFeedAPI, traverseFeed } from '../src/api.mjs';
import { createSourceRateLimiter } from '../../ratelimit/src/source-ratelimit.mjs';
import { encodePageCursor } from '../../pagination/src/pagination.mjs';

// ---------- 1. 事故机理：最小复现（题面的「第一页后前插一个」） ----------

test('事故复现：offset 第一页后前插新商品，第二页起重复并跳过', () => {
  const initial = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, createdAt: 1_000 + i * 1000 }));
  // 旧 offset 链路（升序 id 切片即可演示偏移漂移；前插 id=0）
  const page1 = initial.slice(0, 10); // offset=0, limit=10 -> ids 1..10
  assert.deepEqual(page1.map((p) => p.id), Array.from({ length: 10 }, (_, i) => i + 1));

  const grown = [{ id: 0, createdAt: 500 }, ...initial]; // 有人在前面插了新商品
  const page2Offset = 10; // 第二页起点仍是偏移 10
  const page2 = grown.slice(page2Offset, page2Offset + 10);
  const ids = page2.map((p) => p.id);
  // 起点后移一位：第二页变成 ids 10..19 —— id10 与第一页重复，id20 被跳过
  assert.deepEqual(ids, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.ok(ids.includes(page1[page1.length - 1].id), '第二页开头与第一页末尾重复');
  assert.ok(!ids.includes(20), '原本第二页开头的 id20 被跳过');
  assert.ok(!page1.map((p) => p.id).includes(0), '新插入的 id0 也永远不会被后续偏移覆盖');
});

// ---------- 2. 规模漂移剧本：两条路线的完整性对照 ----------

test('标准漂移剧本：offset 误差显著，cursor 零误差', () => {
  const script = standardDriftScript();
  const offset = runOffsetCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });
  const cursor = runCursorCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });

  // 旧链路确实出问题：有遗漏也有重复
  assert.ok(offset.missingCount > 0, `offset 应出现遗漏，实际 ${offset.missingCount}`);
  assert.ok(offset.duplicateCount > 0, `offset 应出现重复，实际 ${offset.duplicateCount}`);
  assert.ok(traversalErrorRate(offset) > ACCEPTABLE_ERROR, '旧 offset 误差应超过两成门');

  // 新链路完整且唯一
  assert.equal(cursor.ok, true);
  assert.equal(cursor.missingCount, 0);
  assert.equal(cursor.duplicateCount, 0);
  assert.equal(cursor.uniqueCount, cursor.finalCount);
  assert.ok(traversalErrorRate(cursor) <= ACCEPTABLE_ERROR);
});

test('反例：只给 offset 加总数，遗漏照样存在', () => {
  const script = standardDriftScript();
  const offset = runOffsetCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });
  // offset 响应里一直带 total（当前长度），抓取方照样按偏移翻页
  assert.ok(offset.missingCount > 0);
  const decision = chooseStrategy(script);
  assert.ok(decision.counterexample.includes('total'));
  assert.equal(decision.choice, 'cursor');
});

// ---------- 3. 重放一致性：同一遍历两次给同样的商品集合 ----------

test('验收：同一次遍历重放两次，商品集合与顺序完全一致', () => {
  const rows = makeProducts(300, { tieEvery: 17 }); // 含同时间戳批次
  const replay = replayCursorTwice(rows, { pageSize: 37 });
  assert.equal(replay.sameSequence, true);
  assert.equal(replay.sameSet, true);
  assert.equal(replay.first.uniqueCount, 300);
  assert.equal(replay.second.uniqueCount, 300);
});

test('通过 API 遍历重放两次结果相同', async () => {
  const store = createProductStore(makeProducts(120, { tieEvery: 5 }));
  const api = createFeedAPI({ store });
  const run1 = await traverseFeed(api);
  const run2 = await traverseFeed(api);
  assert.deepEqual(run1.ids, run2.ids);
  assert.deepEqual([...run1.uniqueIds].sort((a, b) => a - b), [...run2.uniqueIds].sort((a, b) => a - b));
});

// ---------- 4. 游标失效识别 ----------

test('验收：业务字段变更使键消失时，游标被明确判失效而非静默续抓', () => {
  const rows = makeProducts(20);
  const store = createProductStore(rows);
  const api = createFeedAPI({ store });
  const p1 = api.list({ limit: 5 }); // 末条 id5，键 [ts(5),5]
  const staleCursor = p1.nextCursor;

  // 4a. 严格 API：410 + CURSOR_INVALID
  store.changeSortKey(5, [9_999_999_999_999, 5]); // 排序键第一列（写入时间语义的字段）被改
  assert.throws(() => api.list({ cursor: staleCursor, limit: 5 }), (err) => {
    assert.equal(err.code, 'CURSOR_INVALID');
    assert.equal(err.status, 410);
    return true;
  });

  // 4b. 旧的静默写法不会报错：它只找第一个「更大」的键，锚点不存在也继续
  const silent = silentResumeByGreaterKey(store.snapshot(), staleCursor);
  assert.equal(silent.signal, 'silent');
  assert.equal(silent.anchorExists, false);
  // 静默路径返回了某一段商品且无任何失效信号 —— 与严格 API 形成对照
  assert.ok(Array.isArray(silent.resumedIds));

  // 4c. 稳定键修复：只改 price/stock/name（业务字段但不在排序键里），游标仍有效
  const store2 = createProductStore(makeProducts(20));
  const api2 = createFeedAPI({ store: store2 });
  const q1 = api2.list({ limit: 5 });
  store2.update(5, { price: 0.01, stock: 0, name: '调价后' });
  const q2 = api2.list({ cursor: q1.nextCursor, limit: 5 });
  assert.equal(q2.ok, true);
  assert.deepEqual(q2.items.map((p) => p.id), [6, 7, 8, 9, 10]);
});

test('验收：失效游标电池测试——有效/失效/畸形全部正确分类，误判率为 0', () => {
  const store = createProductStore(makeProducts(40));
  const api = createFeedAPI({ store });
  const good = api.list({ limit: 10 });

  const probes = [
    { cursor: good.nextCursor, expect: 'ok' },
    { cursor: encodePageCursor([1, 999999]), expect: 'invalid' },      // 键不存在
    { cursor: encodePageCursor([1_765_000_000_000 + 9 * 1000, 10]), expect: 'ok' }, // 恰好是 id10 的键? 见下
    { cursor: 'not-a-cursor', expect: 'malformed' },
    { cursor: '', expect: 'ok' }, // 空游标 = 首页
  ];
  // 第三条：id10 的 createdAt = start + 9*stepMs（makeProducts 从 i=0 开始，id=i+1）
  probes[2].cursor = encodePageCursor([1_765_000_000_000 + 9 * 1000, 10]);

  let errors = 0;
  for (const probe of probes) {
    try {
      const page = api.list({ cursor: probe.cursor || null, limit: 10 });
      if (probe.expect !== 'ok') errors += 1;
      if (probe.expect === 'ok' && !page.ok) errors += 1;
    } catch (err) {
      if (probe.expect === 'invalid' && err.code !== 'CURSOR_INVALID') errors += 1;
      else if (probe.expect === 'malformed' && err.code !== 'CURSOR_MALFORMED') errors += 1;
      else if (probe.expect === 'ok') errors += 1;
    }
  }
  assert.equal(errors, 0);
  // 5 个探针，分类错误率 0 <= 20%
  assert.ok(errors / probes.length <= ACCEPTABLE_ERROR);
});

// ---------- 5. 近似总数来源与两成误差 ----------

test('验收：响应总数是表统计密度估算且标注来源；多组夹具误差 ≤ 20%', () => {
  const cases = [
    makeProducts(200),
    makeProducts(1000),
    makeProducts(5000),
  ];
  for (const rows of cases) {
    const store = createProductStore(rows, { statsOptions: { blockSize: 64, sampleRatio: 0.3, seed: 11 } });
    store.refreshStats();
    const est = store.totalEstimate();
    assert.equal(est.estimated, true);
    assert.match(est.source, /^table_stats/);
    const err = relativeError(est.total, rows.length);
    assert.ok(err <= ACCEPTABLE_ERROR, `n=${rows.length} 估算 ${est.total} 误差 ${err}`);

    const api = createFeedAPI({ store });
    const body = api.list({ limit: 20 });
    assert.equal(body.totalEstimated, true);
    assert.equal(body.totalSource, est.source);
  }
});

test('估算依据是采样密度：密度 × 块数，而不是全扫 COUNT', () => {
  const stats = {
    kind: 'block_density',
    totalBlocks: 10,
    sampledBlocks: [
      { block: 0, rows: 60 }, { block: 1, rows: 64 }, { block: 2, rows: 56 },
    ],
  };
  const est = estimateTotalFromDensity(stats);
  // 密度 = (60+64+56)/3 = 60；T̂ = 60 * 10 = 600
  assert.equal(est.density, 60);
  assert.equal(est.total, 600);
});

// ---------- 6. 按来源限流 ----------

test('验收：高并发来源被限流，其他来源与 IP 兜底不受影响', async () => {
  const store = createProductStore(makeProducts(200));
  const limiter = createSourceRateLimiter({ limit: 5, windowMs: 60_000 });
  const api = createFeedAPI({ store, limiter });

  // 模拟比价站高并发：同一来源 50 个并发请求
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      api.handle({ method: 'GET', url: `/products?limit=5&_=${i}`, headers: { 'x-source-id': 'price-compare-crawler' } })),
  );
  const allowed = results.filter((r) => r.status === 200);
  const denied = results.filter((r) => r.status === 429);
  assert.equal(allowed.length, 5);
  assert.equal(denied.length, 45);
  assert.ok(denied.every((r) => r.body.code === 'SOURCE_RATE_LIMIT'));
  // 数据库只被放行的 5 次分页查询打到（统计快照不计查询）
  assert.equal(store.statsMetrics().pageQueries, 5);

  // 合作方来源独立配额
  const partner = await api.handle({ method: 'GET', url: '/products', headers: { 'x-source-id': 'partner-b' } });
  assert.equal(partner.status, 200);
  assert.equal(partner.headers['X-RateLimit-Source'], 'partner-b');

  // 无标识请求按 IP 兜底：同一 IP 独立桶，配额同样是 5
  const ip1Results = [];
  for (let i = 0; i < 6; i += 1) {
    ip1Results.push(await api.handle({ method: 'GET', url: '/products', headers: {}, ip: '10.1.0.1' }));
  }
  assert.equal(ip1Results.slice(0, 5).every((r) => r.status === 200), true);
  assert.equal(ip1Results[5].status, 429);
  assert.equal(ip1Results[5].body.identifiedBy, 'ip');
  // 不同 IP 是另一个桶，不受影响
  const ip2 = await api.handle({ method: 'GET', url: '/products', headers: {}, ip: '10.1.0.2' });
  assert.equal(ip2.status, 200);
});

// ---------- 7. 链接去会话参数 ----------

test('验收：首页与分页链接不含会话参数，游标/业务参数保留', async () => {
  const api = createFeedAPI({ store: createProductStore(makeProducts(20)), linkBase: 'https://compare.shop' });
  const home = await api.handle({ method: 'GET', url: '/?JSESSIONID=evil-session&sid=abc&category=food', headers: {} });
  const homeJson = JSON.stringify(home.body.links);
  assert.ok(!/jsessionid/i.test(homeJson));
  assert.ok(!/[?&]sid=/i.test(homeJson));
  assert.ok(home.body.links.products.includes('category=food'));

  const page = api.list({ limit: 5 });
  assert.ok(page.links.next.includes('cursor='));
  assert.ok(!/sid|session/i.test(page.links.next));
});

// ---------- 8. 取舍决策 ----------

test('验收：两条路线各算成本与完整性，决策为 cursor', () => {
  const decision = chooseStrategy();
  assert.equal(decision.choice, 'cursor');
  // 成本：cursor 机制项更多（分数更高）——更贵
  assert.ok(decision.costs.cursor.score > decision.costs.offset.score);
  // 完整性：cursor 误差 0，offset 超门
  assert.equal(decision.completeness.cursor.errorRate, 0);
  assert.ok(decision.completeness.offset.errorRate > ACCEPTABLE_ERROR);
  // 成本清单两条路都非空且可复核
  const script = standardDriftScript();
  const off = runOffsetCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });
  const cur = runCursorCrawl(script.initial, { pageSize: script.pageSize, insertBatches: script.insertBatches });
  assert.ok(off.missingCount + off.duplicateCount > 0);
  assert.equal(cur.missingCount + cur.duplicateCount, 0);
});

// ---------- 9. 端到端：API + 遍历器 + 漂移后稳定 ----------

test('端到端：修复后的抓取任务完整同步 200 商品，无失效、无重启', async () => {
  const store = createProductStore(makeProducts(200, { tieEvery: 10 }), { statsOptions: { seed: 3 } });
  const limiter = createSourceRateLimiter({ limit: 1000, windowMs: 60_000 });
  const api = createFeedAPI({ store, limiter });
  const run = await traverseFeed(api, { mode: 'fail' });
  assert.equal(run.invalid.length, 0);
  assert.equal(run.restarts, 0);
  assert.equal(run.uniqueIds.length, 200);
  assert.equal(run.ids.length, 200);
  // 限流计数：一个来源（遍历器内部直接调 list，不经 handle，所以不限流）
  // 这里通过 handle 再抓首页验证来源头链路
  const res = await api.handle({ method: 'GET', url: '/products?limit=20', headers: { 'x-source-id': 'e2e-spider' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.totalEstimated, true);
  assert.ok(res.body.total <= 200 * 1.2 && res.body.total >= 200 * 0.8);
});
