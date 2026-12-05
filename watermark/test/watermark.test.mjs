
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tile, opacity, mark, coverage } from '../src/watermark.mjs';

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
  const h = (s) => { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x.toString(16).padStart(8, '0'); };
  assert.equal(mark('u1', h, 's'), mark('u1', h, 's'));
});
test('不同盐不同标识', () => {
  const h = (s) => { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x.toString(16).padStart(8, '0'); };
  assert.notEqual(mark('u1', h, 's1'), mark('u1', h, 's2'));
});
test('覆盖不足被指出', () => {
  assert.equal(coverage({ width: 200, height: 200 }, { width: 200, height: 200 }).sparse, true);
});
test('覆盖充足', () => {
  assert.equal(coverage({ width: 600, height: 600 }, { width: 100, height: 100 }).sparse, false);
});
