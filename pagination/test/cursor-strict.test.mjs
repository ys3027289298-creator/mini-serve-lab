import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSortKey,
  encodePageCursor,
  decodePageCursor,
  productSortKey,
  sortByKey,
  cursorPageStrict,
  CURSOR_INVALID,
  CURSOR_MALFORMED,
} from '../src/pagination.mjs';

// 模拟写入顺序：createdAt 是写入时间，id 是唯一主键。
function row(id, createdAt, extra = {}) {
  return { id, createdAt, price: 10 + id, ...extra };
}

test('元组比较按段数值比较，不被字符串拼接坑到', () => {
  assert.equal(compareSortKey([10, 1], [2, 9]), 1);   // 第一键 10 > 2
  assert.equal(compareSortKey([2, 10], [2, 9]), 1);   // 第一键相等比第二键
  assert.equal(compareSortKey([1, 2], [1, 2]), 0);
  assert.equal(compareSortKey([1, 2], [1, 3]), -1);
});

test('复合键：时间相同时用 id 决出全序', () => {
  const sameTs = [row(3, 1000), row(1, 1000), row(2, 1000)];
  const sorted = sortByKey(sameTs);
  assert.deepEqual(sorted.map((r) => r.id), [1, 2, 3]);
});

test('排序按写入时间升序，同时间按 id', () => {
  const rows = [row(9, 3000), row(1, 1000), row(2, 1000), row(8, 2000)];
  assert.deepEqual(sortByKey(rows).map((r) => r.id), [1, 2, 8, 9]);
});

test('游标信封往返且带版本', () => {
  const key = [1700000000000, 7];
  const c = encodePageCursor(key);
  const d = decodePageCursor(c);
  assert.equal(d.ok, true);
  assert.deepEqual(d.key, key);
  assert.equal(d.version, 2);
});

test('畸形游标返回 MALFORMED 而不是抛错或从头开始', () => {
  assert.equal(decodePageCursor('!!!not-base64!!!').ok, false);
  assert.equal(decodePageCursor('').code, CURSOR_MALFORMED);
  const r = cursorPageStrict([row(1, 1)], { cursor: 'garbage', limit: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, CURSOR_MALFORMED);
});

test('第一页从键最小的记录开始，nextCursor 是末条完整键', () => {
  const rows = [row(3, 3000), row(1, 1000), row(2, 2000)];
  const p1 = cursorPageStrict(rows, { limit: 2 });
  assert.equal(p1.ok, true);
  assert.deepEqual(p1.items.map((r) => r.id), [1, 2]);
  assert.equal(p1.hasMore, true);
  const d = decodePageCursor(p1.nextCursor);
  assert.deepEqual(d.key, [2000, 2]);
});

test('下一页起点等于上一页最后一条的排序键之后', () => {
  const rows = Array.from({ length: 25 }, (_, i) => row(i + 1, 1_000 + i * 1000));
  const p1 = cursorPageStrict(rows, { limit: 10 });
  const p2 = cursorPageStrict(rows, { cursor: p1.nextCursor, limit: 10 });
  assert.deepEqual(p2.items.map((r) => r.id), Array.from({ length: 10 }, (_, i) => i + 11));
  const p3 = cursorPageStrict(rows, { cursor: p2.nextCursor, limit: 10 });
  assert.deepEqual(p3.items.map((r) => r.id), [21, 22, 23, 24, 25]);
  assert.equal(p3.nextCursor, null);
  assert.equal(p3.hasMore, false);
});

test('抓取期间前面插入新商品：游标遍历不重复不遗漏', () => {
  const initial = Array.from({ length: 25 }, (_, i) => row(i + 1, 1_000 + i * 1000));
  const p1 = cursorPageStrict(initial, { limit: 5 }); // ids 1..5
  // 新商品写入时间更晚 -> 升序键在末尾；另一类「前插」若键更小也一样安全
  const grown = [
    ...initial,
    row(26, 1_000 + 25 * 1000), // 键最大，落在末尾
    row(0, 500),                // 键最小，落在最前
  ];
  const collected = [];
  let cursor = p1.nextCursor;
  for (let i = 0; i < 10; i += 1) {
    const p = cursorPageStrict(grown, { cursor, limit: 5 });
    assert.equal(p.ok, true);
    collected.push(...p.items.map((r) => r.id));
    if (!p.nextCursor) break;
    cursor = p.nextCursor;
  }
  // 从 id6 开始到 26，外加最小键的 id0 不会被本次续抓覆盖（它在锚点之前）
  // —— 这正是游标语义：续抓只拿锚点之后；完整遍历应从 null 开始。
  assert.deepEqual(collected, Array.from({ length: 21 }, (_, i) => i + 6));

  // 完整重放（从 null 开始、数据已含插入）应拿到全部 27 个且无重复
  const all = [];
  cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const p = cursorPageStrict(grown, { cursor, limit: 5 });
    all.push(...p.items.map((r) => r.id));
    if (!p.nextCursor) break;
    cursor = p.nextCursor;
  }
  assert.equal(all.length, 27);
  assert.equal(new Set(all).size, 27);
  assert.deepEqual(all[0], 0);
  assert.equal(all[all.length - 1], 26);
});

test('业务字段变更导致排序键找不到：返回 CURSOR_INVALID，不静默从头', () => {
  const rows = [row(1, 1000, { price: 10 }), row(2, 2000), row(3, 3000)];
  const p1 = cursorPageStrict(rows, { limit: 1 });
  // p1 末条是 id1，游标键 [1000,1]
  assert.deepEqual(decodePageCursor(p1.nextCursor).key, [1000, 1]);

  // 业务字段被当成排序键的一部分而变化（这里模拟 createdAt 被改写）
  rows[0].createdAt = 9999;
  const stale = cursorPageStrict(rows, { cursor: p1.nextCursor, limit: 10 });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, CURSOR_INVALID);
  assert.deepEqual(stale.error.key, [1000, 1]);
});

test('锚点行被删除同样判定失效', () => {
  const rows = [row(1, 1000), row(2, 2000)];
  const p1 = cursorPageStrict(rows, { limit: 1 });
  const afterDelete = rows.filter((r) => r.id !== 1);
  const r = cursorPageStrict(afterDelete, { cursor: p1.nextCursor, limit: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, CURSOR_INVALID);
});

test('稳定键：只改业务字段（价格/库存）旧游标继续有效', () => {
  const rows = [row(1, 1000, { price: 10, stock: 100 }), row(2, 2000), row(3, 3000)];
  const p1 = cursorPageStrict(rows, { limit: 2 });
  rows[0].price = 999;
  rows[0].stock = 0;
  const p2 = cursorPageStrict(rows, { cursor: p1.nextCursor, limit: 10 });
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.items.map((r) => r.id), [3]);
});

test('productSortKey 优先使用单调 writeSeq', () => {
  const p = { id: 9, createdAt: 5000, writeSeq: 1 };
  assert.deepEqual(productSortKey(p), [1, 9]);
});
