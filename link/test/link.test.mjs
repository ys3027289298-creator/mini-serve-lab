
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, cursor, clampPage, needsTotal } from '../src/link.mjs';

test('第一页没有上一页', () => {
  const r = build('/api/items', { page: 1, perPage: 10, total: 100 });
  assert.ok(!r.header.includes('rel="prev"'));
});
test('中间页有前后', () => {
  const r = build('/api/items', { page: 5, perPage: 10, total: 100 });
  assert.ok(r.header.includes('rel="next"'));
  assert.ok(r.header.includes('rel="prev"'));
});
test('最后一页没有下一页', () => {
  const r = build('/api/items', { page: 10, perPage: 10, total: 100 });
  assert.ok(!r.header.includes('rel="next"'));
});
test('总页数计算', () => {
  assert.equal(build('/a', { page: 1, perPage: 10, total: 95 }).pages, 10);
});
test('已有查询串时用与号', () => {
  assert.ok(build('/a?x=1', { page: 2, perPage: 10, total: 100 }).header.includes('&page=2'));
});
test('无游标时只带限制', () => {
  assert.equal(cursor('/a', null).hasCursor, false);
});
test('有游标时编码', () => {
  assert.ok(cursor('/a', 'k 1').url.includes('cursor=k%201'));
});
test('页码上限夹住', () => {
  assert.equal(clampPage(99, 5), 5);
});
test('页码下限夹住', () => {
  assert.equal(clampPage(0, 5), 1);
});
test('零页时返回第一页', () => {
  assert.equal(clampPage(3, 0), 1);
});
test('偏移分页需要总数', () => {
  assert.equal(needsTotal('offset'), true);
});
test('游标分页不需要总数', () => {
  assert.equal(needsTotal('cursor'), false);
});
