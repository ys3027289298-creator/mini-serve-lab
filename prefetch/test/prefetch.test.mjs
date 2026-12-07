
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidates, filter, rank, limit } from '../src/prefetch.mjs';

test('按最近访问排序', () => {
  assert.deepEqual(candidates(['a', 'b', 'a'], 2), ['a', 'b']);
});
test('限制返回条数', () => {
  assert.equal(candidates(['a', 'b', 'c'], 2).length, 2);
});
test('访问过的被过滤', () => {
  assert.deepEqual(filter(['a', 'b'], ['a']), ['b']);
});
test('都没访问过全留', () => {
  assert.equal(filter(['a', 'b'], []).length, 2);
});
test('距离近的排前面', () => {
  const r = rank([{ at: 10 }, { at: 1 }], 0);
  assert.equal(r[0].at, 1);
});
test('分数在零到一之间', () => {
  const r = rank([{ at: 10 }], 0);
  assert.ok(r[0].score > 0 && r[0].score <= 1);
});
test('预算内的直接跑', () => {
  assert.equal(limit([1, 2], 5).run.length, 2);
});
test('超预算的排队', () => {
  assert.equal(limit([1, 2, 3], 2).queue.length, 1);
});
