import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createProductStore, makeProducts } from '../src/products.mjs';
import {
  buildBlockStats,
  sampleBlockStats,
  estimateTotalFromDensity,
  estimateTotalFromReltuples,
  relativeError,
  withinErrorBound,
} from '../src/stats-total.mjs';
import { createFeedAPI, FeedCursorError, traverseFeed } from '../src/api.mjs';
import { createSourceRateLimiter } from '../../ratelimit/src/source-ratelimit.mjs';
import { encodePageCursor } from '../../pagination/src/pagination.mjs';

test('密度估算：统计采样给出的近似总数误差在两成内且标记估算', () => {
  for (const size of [300, 2000, 12345]) {
    const rows = makeProducts(size);
    const stats = buildBlockStats(rows, { blockSize: 64, sampleRatio: 0.25, seed: 42 });
    const est = estimateTotalFromDensity(stats);
    assert.equal(est.estimated, true);
    assert.equal(est.source, 'table_stats:block_density');
    assert.ok(est.total > 0);
    const err = relativeError(est.total, size);
    assert.ok(withinErrorBound(est.total, size, 0.2), `size=${size} 误差 ${err}`);
  }
});

test('密度估算对块填充不均（死元组/删除）仍稳健', () => {
  // 100 个块，每块存活 32~64 行，真值 = 块计数之和
  const counts = Array.from({ length: 100 }, (_, i) => 32 + ((i * 37) % 33));
  const exact = counts.reduce((a, b) => a + b, 0);
  const s = sampleBlockStats(counts, { sampleRatio: 0.3, seed: 7 });
  const est = estimateTotalFromDensity(s);
  assert.ok(withinErrorBound(est.total, exact, 0.2), `err=${relativeError(est.total, exact)}`);
});

test('reltuples 路径直接采用统计值并标记估算', () => {
  const est = estimateTotalFromReltuples({ reltuples: 9876, relpages: 154 });
  assert.equal(est.total, 9876);
  assert.equal(est.estimated, true);
  assert.equal(est.source, 'pg_class.reltuples');
});

test('API 列表：游标链遍历全量商品，响应带近似总数与干净链接', async () => {
  const store = createProductStore(makeProducts(50), { statsOptions: { seed: 1 } });
  const api = createFeedAPI({ store, linkBase: 'https://api.shop.example' });

  const first = api.list({ limit: 20 });
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].id, 1);
  assert.equal(first.totalEstimated, true);
  assert.equal(first.totalSource, 'table_stats:block_density');
  assert.ok(Math.abs(first.total - 50) / 50 <= 0.2);
  assert.ok(first.nextCursor);
  assert.ok(first.links.next.includes('cursor='));
  assert.ok(!first.links.next.includes('sid='));

  const traversed = await traverseFeed(api, { mode: 'fail' });
  assert.equal(traversed.ids.length, 50);
  assert.equal(traversed.uniqueIds.length, 50);
  assert.deepEqual(traversed.ids[0], 1);
  assert.deepEqual(traversed.ids[49], 50);
});

test('API：稳定键下改业务字段不影响游标续抓', () => {
  const store = createProductStore(makeProducts(10));
  const api = createFeedAPI({ store });
  const p1 = api.list({ limit: 3 });
  store.update(p1.items[2].id, { price: 0.01, stock: 0, name: '改名了' });
  const p2 = api.list({ cursor: p1.nextCursor, limit: 3 });
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.items.map((p) => p.id), [4, 5, 6]);
});

test('API：游标键找不到时抛 FeedCursorError（410/CURSOR_INVALID），不静默从头', () => {
  const store = createProductStore(makeProducts(10));
  const api = createFeedAPI({ store });
  const p1 = api.list({ limit: 3 });
  store.remove(p1.items[2].id); // 锚点行被删（p1 末条是 id3）
  assert.throws(
    () => api.list({ cursor: p1.nextCursor, limit: 3 }),
    (err) => err instanceof FeedCursorError && err.code === 'CURSOR_INVALID' && err.status === 410,
  );
});

test('API：畸形游标返回 400/CURSOR_MALFORMED', async () => {
  const api = createFeedAPI({ store: createProductStore(makeProducts(5)) });
  const res = await api.handle({ method: 'GET', url: '/products?cursor=!!!&limit=5', headers: {} });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'CURSOR_MALFORMED');
});

test('HTTP 处理：失效游标映射为 410 响应体', async () => {
  const store = createProductStore(makeProducts(10));
  const api = createFeedAPI({ store });
  const p1 = api.list({ limit: 2 });
  store.changeSortKey(p1.items[1].id, [9_999_999_999_999, p1.items[1].id]);
  const res = await api.handle({ method: 'GET', url: `/products?cursor=${encodeURIComponent(p1.nextCursor)}`, headers: {} });
  assert.equal(res.status, 410);
  assert.equal(res.body.error, 'CURSOR_INVALID');
});

test('HTTP 处理：按来源限流，超配额 429 且不查库；来源隔离', async () => {
  const store = createProductStore(makeProducts(100));
  const limiter = createSourceRateLimiter({ limit: 2, windowMs: 60_000 });
  const api = createFeedAPI({ store, limiter });

  const r1 = await api.handle({ method: 'GET', url: '/products?limit=5', headers: { 'x-source-id': 'spider-A' } });
  const r2 = await api.handle({ method: 'GET', url: '/products?limit=5', headers: { 'x-source-id': 'spider-A' } });
  const r3 = await api.handle({ method: 'GET', url: '/products?limit=5', headers: { 'x-source-id': 'spider-A' } });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(r3.body.code, 'SOURCE_RATE_LIMIT');
  assert.equal(r3.headers['Retry-After'], '60');
  assert.equal(r3.headers['X-RateLimit-Source'], 'spider-A');
  // 被限流的请求没有到达分页查询（前两次各一次游标页查询）
  assert.equal(store.statsMetrics().pageQueries, 2);

  // 另一个来源不受影响
  const rb = await api.handle({ method: 'GET', url: '/products?limit=5', headers: { 'x-source-id': 'spider-B' } });
  assert.equal(rb.status, 200);
  assert.equal(rb.headers['X-RateLimit-Remaining'], '1');

  // 无头请求按 IP 兜底，独立桶
  const ri = await api.handle({ method: 'GET', url: '/products', headers: {}, ip: '203.0.113.55' });
  assert.equal(ri.status, 200);
  assert.equal(ri.headers['X-RateLimit-Source'], '203.0.113.55');
});

test('HTTP 处理：首页链接去掉会话参数；路径 ;jsessionid 仍能路由', async () => {
  const api = createFeedAPI({ store: createProductStore(makeProducts(5)), linkBase: 'https://shop.example' });
  const home = await api.handle({ method: 'GET', url: '/?sid=SESSION-XYZ&category=数码', headers: {} });
  assert.equal(home.status, 200);
  assert.equal(home.body.removedSessionParams[0].key, 'sid');
  assert.ok(!home.body.links.products.includes('sid='));
  assert.ok(home.body.links.products.includes('category='));

  const matrix = await api.handle({ method: 'GET', url: '/products/1;jsessionid=ABC?limit=3', headers: {} });
  // /products/1 不匹配列表路由（列表路由是精确 /products），但矩阵段被剥离后路径是 /products/1 -> 404?
  // 这里验证 /products;jsessionid= 形态能正确路由到列表
  const listMatrix = await api.handle({ method: 'GET', url: '/products;jsessionid=ABC?limit=3', headers: {} });
  assert.equal(listMatrix.status, 200);
  assert.equal(listMatrix.body.items.length, 3);
  assert.ok(!JSON.stringify(listMatrix.body.links).includes('jsessionid'));
  void matrix;
});

test('遍历器：invalid 模式默认抛出；restart 模式显式重启并计数', async () => {
  const store = createProductStore(makeProducts(10));
  const api = createFeedAPI({ store });
  const p1 = api.list({ limit: 2 });
  const staleCursor = p1.nextCursor; // 锚点是 p1 末条 id2 的键
  store.remove(p1.items[1].id); // 删掉锚点行 -> 旧游标失效

  await assert.rejects(
    () => traverseFeed(api, { mode: 'fail', initialCursor: staleCursor }),
    (err) => err instanceof FeedCursorError && err.code === 'CURSOR_INVALID',
  );

  const events = [];
  const run = await traverseFeed(api, { mode: 'restart', initialCursor: staleCursor, onEvent: (e) => events.push(e.type) });
  assert.ok(run.invalid.length >= 1);
  assert.equal(run.restarts, 1);
  assert.ok(events.includes('cursor-invalid'));
  assert.ok(events.includes('explicit-restart'));
  // 重启后从头部完整抓完（删除 1 条后剩 9 条）
  assert.equal(run.uniqueIds.length, 9);
});

test('游标串本身是不透明的：直接构造的失效键也能被 API 识别', () => {
  const store = createProductStore(makeProducts(3));
  const api = createFeedAPI({ store });
  const bogus = encodePageCursor([123456789, 999]);
  assert.throws(
    () => api.list({ cursor: bogus }),
    (err) => err.code === 'CURSOR_INVALID',
  );
});
