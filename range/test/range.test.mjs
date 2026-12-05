
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, resumeOffset, multipartBoundary, chunkSize } from '../src/range.mjs';

test('合并重叠区间', () => {
  const r = plan([{ start: 0, end: 10 }, { start: 5, end: 20 }], 100);
  assert.deepEqual(r, [{ start: 0, end: 20 }]);
});
test('相接的区间合并', () => {
  const r = plan([{ start: 0, end: 9 }, { start: 10, end: 19 }], 100);
  assert.equal(r.length, 1);
});
test('不重叠的保留两段', () => {
  const r = plan([{ start: 0, end: 9 }, { start: 20, end: 29 }], 100);
  assert.equal(r.length, 2);
});
test('越界被夹住', () => {
  const r = plan([{ start: 90, end: 200 }], 100);
  assert.equal(r[0].end, 99);
});
test('续传从指定偏移', () => {
  assert.equal(resumeOffset('bytes=500-', 1000).offset, 500);
});
test('无范围头表示全量', () => {
  assert.equal(resumeOffset(null, 1000).full, true);
});
test('偏移超过总长退回全量', () => {
  assert.equal(resumeOffset('bytes=2000-', 1000).reason, 'beyond_end');
});
test('多段响应带边界', () => {
  const b = multipartBoundary([{ start: 0, end: 9, total: 100, data: 'x' }], 'B');
  assert.ok(b.includes('--B'));
  assert.ok(b.endsWith('--B--'));
});
test('多段带内容范围头', () => {
  const b = multipartBoundary([{ start: 0, end: 9, total: 100, data: 'x' }], 'B');
  assert.ok(b.includes('bytes 0-9/100'));
});
test('块大小有下限', () => {
  assert.equal(chunkSize(1), 65536);
});
test('块大小有上限', () => {
  assert.equal(chunkSize(1e12), 4194304);
});
test('中等文件按十六分之一', () => {
  assert.equal(chunkSize(1600000), 100000);
});
