
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tile, opacity, mark, coverage, createRegistry, saltWindow, epochOf, stamp, assertStamped } from '../src/watermark.mjs';

const h = (s) => { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x.toString(16).padStart(8, '0'); };

test('铺满整个区域', () => {
  const t = tile({ width: 300, height: 300 }, { width: 100, height: 100 });
  assert.equal(t.length, 9);
});
test('隔行错位', () => {
  const t = tile({ width: 200, height: 200 }, { width: 100, height: 100 });
  assert.equal(t[1].y, 0);
  assert.equal(t[2].x, 50);
});
test('带旋转角', () => {
  assert.equal(tile({ width: 100, height: 100 }, { width: 100, height: 100 })[0].rotate, -20);
});
test('强度下限', () => {
  assert.equal(opacity(0), 0.04);
});
test('强度上限', () => {
  assert.equal(opacity(1), 0.12);
});
test('中间值线性', () => {
  assert.ok(Math.abs(opacity(0.5) - 0.08) < 1e-9);
});
test('追溯标识稳定', () => {
  assert.equal(mark('u1', h, 's', 1000), mark('u1', h, 's', 1000));
});
test('不同盐不同标识', () => {
  assert.notEqual(mark('u1', h, 's1', 1000), mark('u1', h, 's2', 1000));
});
test('同一用户不同时间不同标识', () => {
  assert.notEqual(mark('u1', h, 's', 1000), mark('u1', h, 's', 2000));
});
test('同一内容不同用户不同标识', () => {
  // 标识不依赖文件内容，同一份内容两个人下载也必须能分开
  assert.notEqual(mark('u1', h, 's', 1000), mark('u2', h, 's', 1000));
});
test('标识里不含明文工号', () => {
  const code = mark('EMP-3027289298', h, 's', 1000);
  assert.equal(code.includes('3027289298'), false);
});
test('没有用户不产出标识', () => {
  assert.throws(() => mark(undefined, h, 's', 1000));
});
test('没有时间不产出标识', () => {
  assert.throws(() => mark('u1', h, 's'));
});
test('覆盖不足被指出', () => {
  assert.equal(coverage({ width: 200, height: 200 }, { width: 200, height: 200 }).sparse, true);
});
test('覆盖充足', () => {
  assert.equal(coverage({ width: 600, height: 600 }, { width: 100, height: 100 }).sparse, false);
});

test('反查表能还原到人', () => {
  const r = createRegistry();
  const code = mark('u1', h, 's', 1000);
  r.bind(code, 'u1', 1000);
  assert.equal(r.resolve(code).userId, 'u1');
});
test('未登记的标识查不到', () => {
  assert.equal(createRegistry().resolve('DEADBEEF'), null);
});
test('同一人重复登记不报错', () => {
  const r = createRegistry();
  r.bind('X', 'u1', 1000);
  r.bind('X', 'u1', 2000);
  assert.equal(r.size(), 1);
});
test('标识撞到另一个人时拒绝', () => {
  const r = createRegistry();
  r.bind('X', 'u1', 1000);
  assert.throws(() => r.bind('X', 'u2', 2000));
});

test('盐保留期覆盖追查窗口', () => {
  // 轮换前一刻导出的文件，在窗口末尾仍在保留期内
  assert.equal(saltWindow(86_400_000).retentionMs, 2 * 86_400_000);
});
test('追查窗口必须为正', () => {
  assert.throws(() => saltWindow(0));
});
test('同一窗口内同期盐', () => {
  const w = saltWindow(1000);
  assert.equal(epochOf(1400, w.epochMs), epochOf(1999, w.epochMs));
});
test('跨窗口换期', () => {
  const w = saltWindow(1000);
  assert.notEqual(epochOf(1400, w.epochMs), epochOf(2400, w.epochMs));
});

test('导出必带标识', () => {
  const out = stamp({ width: 300, height: 200 }, 'ABC123');
  assert.equal(out.watermark.code, 'ABC123');
  assert.ok(out.watermark.marks.length > 0);
});
test('没标识拒绝导出', () => {
  assert.throws(() => stamp({ width: 10, height: 10 }, ''));
});
test('强度进到导出结果', () => {
  assert.ok(Math.abs(stamp({ width: 10, height: 10 }, 'C', { strength: 0 }).watermark.opacity - 0.04) < 1e-9);
});
test('产出文件未盖章被指出', () => {
  assert.throws(() => assertStamped({ width: 10, height: 10 }));
  assert.equal(assertStamped(stamp({ width: 10, height: 10 }, 'C')).watermark.code, 'C');
});
