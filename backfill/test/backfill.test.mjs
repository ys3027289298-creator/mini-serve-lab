
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunks, resume, batchId, verify } from '../src/backfill.mjs';

test('按大小分批', () => {
  assert.equal(chunks(10, 3).length, 4);
});
test('最后一批不足整块', () => {
  assert.equal(chunks(10, 3).pop().to, 10);
});
test('总数为零不分批', () => {
  assert.equal(chunks(0, 5).length, 0);
});
test('无断点从头开始', () => {
  assert.equal(resume({ total: 10 }).from, 0);
});
test('有断点从断点继续', () => {
  assert.equal(resume({ total: 10, cursor: 4 }).from, 4);
});
test('到达末尾算完成', () => {
  assert.equal(resume({ total: 4, cursor: 4 }).done, true);
});
test('批次标识含范围', () => {
  assert.equal(batchId('j', 0, 5), 'j:0-5');
});
test('总数相等校验通过', () => {
  assert.equal(verify(10, 10).ok, true);
});
test('总数不等给出差额', () => {
  assert.equal(verify(10, 8).diff, -2);
});
