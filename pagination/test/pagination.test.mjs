
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampLimit, offsetPage, cursorPage, encodeCursor, decodeCursor } from '../src/pagination.mjs';

const items = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));

test('默认 limit', () => {
  assert.equal(clampLimit(undefined), 20);
});
test('limit 上限封顶', () => {
  assert.equal(clampLimit(999), 100);
});
test('limit 非法回默认', () => {
  assert.equal(clampLimit(-5), 20);
});
test('offset 第一页', () => {
  const p = offsetPage(items, { offset: 0, limit: 10 });
  assert.equal(p.items.length, 10);
  assert.equal(p.next, 10);
});
test('offset 最后一页 next 为 null', () => {
  const p = offsetPage(items, { offset: 20, limit: 10 });
  assert.equal(p.items.length, 5);
  assert.equal(p.next, null);
});
test('offset 越界返回空', () => {
  const p = offsetPage(items, { offset: 999, limit: 10 });
  assert.equal(p.items.length, 0);
});
test('cursor 往返', () => {
  assert.equal(decodeCursor(encodeCursor(42)), 42);
});
test('cursor 非法返回 null', () => {
  assert.equal(decodeCursor('!!!'), null);
});
test('cursor 第一页', () => {
  const p = cursorPage(items, { limit: 10 });
  assert.equal(p.items[0].id, 1);
  assert.ok(p.next);
});
test('cursor 第二页从上一页末尾之后开始', () => {
  const p1 = cursorPage(items, { limit: 10 });
  const p2 = cursorPage(items, { cursor: p1.next, limit: 10 });
  assert.equal(p2.items[0].id, 11);
});
test('cursor 最后一页 next 为 null', () => {
  const p = cursorPage(items, { cursor: encodeCursor(20), limit: 10 });
  assert.equal(p.next, null);
});
test('插入新数据时 cursor 不重复', () => {
  const p1 = cursorPage(items, { limit: 5 });
  const grown = [{ id: 0 }, ...items];
  const p2 = cursorPage(grown, { cursor: p1.next, limit: 5 });
  assert.equal(p2.items[0].id, 6);
});
