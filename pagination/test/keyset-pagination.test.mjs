
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampLimit,
  offsetPage,
  cursorPage,
  encodeCursor,
  decodeCursor,
  encodeKeysetCursor,
  decodeKeysetCursor,
  keysetCursorMaxLength,
  compareDecimalKey,
  compareKeysetKey,
  keysetSeekIndex,
  keysetPage,
  keysetWhereClause,
  shouldRetireOffset,
  retirementThreshold,
  estimatePageAnchor,
  jumpToPage,
  TIME_KEY_DIGITS,
  ID_KEY_DIGITS,
  GATEWAY_CURSOR_SAFE_LENGTH,
} from '../src/pagination.mjs';

// 确定性伪随机，保证测试可复现。
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 构造带同一秒多条重复的数据集：每个秒桶内 k 条，id 唯一且按插入顺序递增，
// 返回数组本身就是 (createdAt ASC, id ASC) 全序。
function buildDuplicateTimestamps({ n = 2000, perSecond = 7, t0 = 1735689600 } = {}) {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    rows.push({ id: i + 1, createdAt: t0 + Math.floor(i / perSecond) });
  }
  return rows;
}

// 用游标把整份数据翻完，返回按页拼接的 id 序列与每页元信息。
function passAll(rows, { limit = 50, direction = 'asc' } = {}) {
  const ids = [];
  const pages = [];
  let cursor = null;
  let hops = 0;
  for (;;) {
    const p = keysetPage(rows, { cursor, limit, direction });
    pages.push(p);
    for (const r of p.items) ids.push(r.id);
    hops += 1;
    if (!p.next) break;
    cursor = p.next;
    if (hops > rows.length + 1) throw new Error('游标翻页未终止');
  }
  return { ids, pages, hops };
}

test('旧导出保持不变：标量游标往返与非法值', () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
  assert.equal(decodeCursor(encodeCursor(42)), 42);
  assert.equal(decodeCursor('!!!'), null);
  const p1 = cursorPage(items, { limit: 10 });
  const p2 = cursorPage(items, { cursor: p1.next, limit: 10 });
  assert.equal(p2.items[0].id, 11);
  assert.equal(clampLimit(999), 100);
  assert.equal(offsetPage(items, { offset: 999, limit: 10 }).items.length, 0);
});

test('复合游标编解码往返且为 base64url', () => {
  const c = encodeKeysetCursor(1735689600, 123456);
  assert.match(c, /^[A-Za-z0-9_-]+$/);
  assert.equal(decodeKeysetCursor(c).t, '1735689600');
  assert.equal(decodeKeysetCursor(c).id, '123456');
  assert.equal(decodeKeysetCursor(null), null);
  assert.equal(decodeKeysetCursor('!!!'), null);
  assert.equal(decodeKeysetCursor(encodeCursor(42)), null); // 旧 JSON 游标不能误判成复合游标
});

test('游标长度上界由字段宽度推出，且低于网关截断线', () => {
  assert.equal(TIME_KEY_DIGITS, 10);
  assert.equal(ID_KEY_DIGITS, 19);
  assert.equal(keysetCursorMaxLength(), 40); // 30 字节载荷 -> 40 个 base64url 字符
  assert.ok(keysetCursorMaxLength() <= GATEWAY_CURSOR_SAFE_LENGTH);
  // 常规 INT 自增（10 位）时上界 28
  assert.equal(keysetCursorMaxLength({ timeDigits: 10, idDigits: 10 }), 28);
  assert.throws(() => keysetCursorMaxLength({ timeDigits: 0 }), /正整数/);
});

test('大宽度 id 按十进制串比较，不丢精度', () => {
  assert.equal(compareDecimalKey('9999999999999999999', '9223372036854775807'), 1); // 同为 19 位，字典序
  assert.equal(compareDecimalKey('10000000000000000000', '9999999999999999999'), 1); // 20 位大于 19 位
  assert.equal(compareDecimalKey(123, '00123'), 0);
  assert.equal(compareKeysetKey(['100', '9'], ['100', '10'], 'asc'), -1); // 同秒按 id
  assert.equal(compareKeysetKey(['101', '1'], ['100', '9999999999999999999'], 'asc'), 1); // 时间优先
  assert.equal(compareKeysetKey(['100', '9'], ['100', '10'], 'desc'), 1); // desc 整体反向
});

test('同一秒多条重复：asc 复合游标翻完全部行，不重不漏且顺序与 (t,id) 一致', () => {
  const rows = buildDuplicateTimestamps({ n: 2000, perSecond: 7 });
  const expected = [...rows].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id).map((r) => r.id);
  const { ids, pages } = passAll(rows, { limit: 37, direction: 'asc' });
  assert.equal(ids.length, rows.length);
  assert.equal(new Set(ids).size, rows.length);
  assert.deepEqual(ids, expected);
  // 相邻页边界严格衔接：上一页最后一条之后正好是下一页第一条
  for (let i = 1; i < pages.length; i += 1) {
    const prevLast = pages[i - 1].items.at(-1);
    const curFirst = pages[i].items[0];
    const cmp = compareKeysetKey([prevLast.createdAt, prevLast.id], [curFirst.createdAt, curFirst.id], 'asc');
    assert.equal(cmp, -1);
  }
  assert.equal(pages.at(-1).next, null);
});

test('同一份数据用游标翻两遍：行数相同、id 序列完全一致（不重不漏）', () => {
  const rand = mulberry32(20261202);
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    id: i + 1,
    createdAt: 1735689600 + Math.floor(rand() * 400), // 大量同秒重复
  })).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const pass1 = passAll(rows, { limit: 64 });
  const pass2 = passAll(rows, { limit: 64 });
  assert.equal(pass1.ids.length, pass2.ids.length);
  assert.equal(pass1.ids.length, rows.length);
  assert.deepEqual(pass2.ids, pass1.ids);
  assert.equal(new Set(pass1.ids).size, rows.length);
  // 换一个页大小再翻一遍，结果仍是同一份全序
  const pass3 = passAll(rows, { limit: 23 });
  assert.deepEqual(pass3.ids, pass1.ids);
});

test('desc（最新在前）同样不重不漏，顺序为 (t DESC, id DESC)', () => {
  const ascRows = buildDuplicateTimestamps({ n: 1200, perSecond: 5 });
  // 数据库在 DESC 查询时返回的就是遍历序，这里按同一全序排好再交给分页器。
  const rows = [...ascRows].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  const expected = rows.map((r) => r.id);
  const { ids } = passAll(rows, { limit: 40, direction: 'desc' });
  assert.equal(ids.length, rows.length);
  assert.equal(new Set(ids).size, rows.length);
  assert.deepEqual(ids, expected);
  const first = keysetPage(rows, { limit: 5, direction: 'desc' });
  assert.equal(first.items[0].id, expected[0]);
  const second = keysetPage(rows, { cursor: first.next, limit: 5, direction: 'desc' });
  assert.equal(second.items[0].id, expected[5]);
});

test('游标行为空或非法时回到第一页', () => {
  const rows = buildDuplicateTimestamps({ n: 100 });
  assert.equal(keysetSeekIndex(rows, null), 0);
  assert.equal(keysetSeekIndex(rows, 'not-a-cursor'), 0);
  const p = keysetPage(rows, { cursor: '@@@', limit: 10 });
  assert.equal(p.items[0].id, 1);
});

test('keysetWhereClause 给出复合键谓词与索引 DDL，方向正确', () => {
  const c = encodeKeysetCursor(1735689600, 42);
  const asc = keysetWhereClause(c);
  assert.match(asc.where, /created_at \> \?/);
  assert.match(asc.where, /created_at = \? AND id \> \?/);
  assert.deepEqual(asc.params, ['1735689600', '1735689600', '42']);
  assert.match(asc.orderBy, /created_at ASC, id ASC/);
  assert.match(asc.indexDdl, /CREATE INDEX idx_created_at_id ON items\(created_at, id\)/);
  const desc = keysetWhereClause(c, { direction: 'desc', table: 'orders' });
  assert.match(desc.where, /created_at \< \?/);
  assert.match(desc.where, /id \< \?/);
  assert.match(desc.orderBy, /created_at DESC, id DESC/);
  assert.match(desc.indexDdl, /ON orders\(created_at, id\)/);
  assert.equal(keysetWhereClause(null).where, '');
});

test('offset 下线判据随发布节奏取阈值，边界含等号', () => {
  assert.equal(retirementThreshold('forced'), 0.10);
  assert.equal(retirementThreshold('gradual'), 0.01);
  assert.equal(retirementThreshold('mixed'), 0.05);
  assert.equal(shouldRetireOffset({ oldClientRatio: 0.10, cadence: 'forced' }).retire, true);
  assert.equal(shouldRetireOffset({ oldClientRatio: 0.11, cadence: 'forced' }).retire, false);
  assert.equal(shouldRetireOffset({ oldClientRatio: 0.01, cadence: 'gradual' }).retire, true);
  assert.equal(shouldRetireOffset({ oldClientRatio: 0.02, cadence: 'gradual' }).retire, false);
  assert.equal(shouldRetireOffset({ oldClientRatio: 0.05 }).retire, true);
  assert.throws(() => shouldRetireOffset({ oldClientRatio: 1.2 }), /\[0,1\]/);
});

test('跳页估算：均匀分布偏差小，集中分布偏差大，但修正后页内容精确', () => {
  // 均匀：每秒桶固定 8 条，时间在值域内均匀铺开
  const uniform = [];
  const perSecond = 8;
  const n = 20000;
  const t0 = 1700000000;
  for (let i = 0; i < n; i += 1) uniform.push({ id: i + 1, createdAt: t0 + Math.floor(i / perSecond) });
  // 集中：85% 的行挤在时间轴 1% 的突发窗口里
  const rand = mulberry32(77);
  const span = 30 * 24 * 3600;
  const burstStart = t0 + Math.floor(span * 0.4);
  const burstWidth = Math.floor(span * 0.01);
  const concentrated = [];
  for (let i = 0; i < n; i += 1) {
    const t = rand() < 0.85 ? burstStart + Math.floor(rand() * burstWidth) : t0 + Math.floor(rand() * span);
    concentrated.push({ id: i + 1, createdAt: t });
  }
  concentrated.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);

  const limit = 100;
  const pages = [1, 50, 200];
  const uniformErrors = pages.map((page) => estimatePageAnchor(uniform, { page, limit }).correctionRows);
  const concentratedErrors = pages.map((page) => estimatePageAnchor(concentrated, { page, limit }).correctionRows);
  // 均匀时落点误差不超过一个秒桶的量级（<= perSecond 组宽 + 二分取整）
  for (const e of uniformErrors) assert.ok(e <= perSecond + 2, `uniform correction ${e} too large`);
  // 集中时中段页面的估算偏差远大于均匀
  assert.ok(Math.max(...concentratedErrors) > 1000, `concentrated correction should be large, got ${concentratedErrors}`);
  assert.ok(Math.max(...concentratedErrors) > Math.max(...uniformErrors) * 50);

  // 无论估算偏差多大，jumpToPage 修正后的页与精确 offset 切片逐行一致
  for (const rows of [uniform, concentrated]) {
    for (const page of [1, 37, 200]) {
      const jumped = jumpToPage(rows, { page, limit });
      const start = (page - 1) * limit;
      const exact = rows.slice(Math.min(start, rows.length), Math.min(start, rows.length) + limit);
      assert.deepEqual(jumped.items.map((r) => r.id), exact.map((r) => r.id));
      assert.equal(jumped.offset, Math.min(start, rows.length));
    }
  }
});

test('offset 与 cursor 两套接口在同一数据集上对同一页给出相同行集合', () => {
  const rows = buildDuplicateTimestamps({ n: 500, perSecond: 4 });
  // offset 按数组当前顺序（已按 t,id 排序）取第 3 页
  const off = offsetPage(rows, { offset: 20, limit: 10 });
  // cursor 顺序翻到第 3 页
  let cursor = null;
  let third = null;
  for (let page = 1; page <= 3; page += 1) {
    const p = keysetPage(rows, { cursor, limit: 10 });
    if (page === 3) third = p;
    cursor = p.next;
  }
  assert.deepEqual(third.items.map((r) => r.id), off.items.map((r) => r.id));
});
