
// 三层联动：前端序号保护 → 缓存（空值不缓存）→ 前缀补全（分词回归门槛）
// 复现「突然大面积空」的完整链路，并验证三处修复缺一不可
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIndex, tokenize } from '../src/search.mjs';
import { createCache } from '../../cache/src/cache.mjs';
import { createLatestGuard } from '../../latest/src/latest.mjs';

// 模拟一次补全请求经过缓存与索引；人为控制延迟以制造乱序
function buildService() {
  const ix = createIndex();
  ix.add('d1', 'redis 缓存设计');
  ix.add('d2', 'redis 缓存穿透');
  const cache = createCache(); // 默认空结果不缓存
  const backend = async (prefix) => cache.get(prefix, async () => ix.complete(prefix));
  return { ix, cache, backend };
}

test('全链路：乱序的空响应不会覆盖最新的非空响应', async () => {
  const { backend } = buildService();
  const guard = createLatestGuard();
  const rendered = [];
  const slowEmpty = (ms) => new Promise((r) => setTimeout(() => r([]), ms));

  const p1 = guard.run(() => slowEmpty(30)).then((r) => { if (!r.stale) rendered.push(r.value); });
  const p2 = guard.run((id) => new Promise((res) =>
    setTimeout(() => res(backend('red')), 5))
  ).then((r) => { if (!r.stale) rendered.push(r.value); });
  await Promise.all([p1, p2]);

  assert.deepEqual(rendered, [[{ term: 'redis', df: 2 }]]);
});

test('全链路：第一次逻辑空不污染缓存，分词修复后同前缀立刻恢复', async () => {
  const { backend, cache } = buildService();
  assert.deepEqual(await backend('缓'), []);          // 单字前缀，逻辑空
  assert.equal(cache.size(), 0);                        // 空结果未入缓存
  assert.deepEqual(await backend('缓存'), [{ term: '缓存', df: 2 }]);
});

test('全链路：坏词典被回归门槛拦在发布前，线上根本看不到空结果', () => {
  const { ix } = buildService();
  const badAnalyze = (text) => tokenize(text).flatMap((t) =>
    /^[一-鿿]+$/.test(t) ? [...t] : [t]
  );
  const bad = createIndex({ analyze: badAnalyze });
  bad.add('d1', 'redis 缓存设计');
  const gate = bad.recallGate(['red', '缓存', '设计']);
  assert.equal(gate.pass, false);
  // 健康索引上同样的前缀集通过门槛
  assert.equal(ix.recallGate(['red', '缓存', '设计']).pass, true);
});

test('验收：同一串输入重放两次，补全结果完全一致', async () => {
  const run = async () => {
    const { backend } = buildService();
    const guard = createLatestGuard();
    const out = [];
    const jobs = ['缓', '缓存', 'red'].map((p, i) =>
      guard.run(() => new Promise((res) =>
        setTimeout(() => res(backend(p)), (3 - i) * 10))
      ).then((r) => { if (!r.stale) out.push(r.value); })
    );
    await Promise.all(jobs);
    return out;
  };
  const first = await run();
  const second = await run();
  assert.ok(first.length > 0);
  assert.deepEqual(first, second);
});
