
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpload, chunkSizeFor } from '../src/upload.mjs';

test('开始分片', () => {
  const u = createUpload({ chunkSize: 100 });
  assert.equal(u.begin('abc', 350).chunks, 4);
});
test('零字节至少一片', () => {
  assert.equal(createUpload().begin('e', 0).chunks, 1);
});
test('非法大小被拒', () => {
  assert.equal(createUpload().begin('x', -1).reason, 'bad_size');
});
test('上传一片', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 20);
  assert.equal(u.put(sessionId, 0, 'aaaaaaaaaa').received, 1);
});
test('重复片幂等：重试不报错也不重复计数', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 20);
  u.put(sessionId, 0, 'x');
  const again = u.put(sessionId, 0, 'x');
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(again.received, 1);
});
test('越界片被拒', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 20);
  assert.equal(u.put(sessionId, 5, 'x').reason, 'bad_index');
});
test('缺片不能合并', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 20);
  u.put(sessionId, 0, 'x');
  const r = u.finish(sessionId);
  assert.equal(r.reason, 'incomplete');
  assert.deepEqual(r.missing, [1]);
});
test('齐了可以合并', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 20);
  u.put(sessionId, 0, 'x'); u.put(sessionId, 1, 'y');
  assert.equal(u.finish(sessionId).ok, true);
});
test('合并后可秒传', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 10);
  u.put(sessionId, 0, 'x'); u.finish(sessionId);
  const again = u.begin('f', 10);
  assert.equal(again.instant, true);
});
test('进度可查，缺片清单用于断点续传', () => {
  const u = createUpload({ chunkSize: 10 });
  const { sessionId } = u.begin('f', 30);
  u.put(sessionId, 0, 'x');
  const p = u.progress(sessionId);
  assert.equal(p.ratio, 1 / 3);
  assert.deepEqual(p.missing, [1, 2]);
});
test('无会话返回 null', () => {
  assert.equal(createUpload().progress('nope'), null);
});
test('同文件并发上传：两个会话互不覆盖', () => {
  const u = createUpload({ chunkSize: 10 });
  const a = u.begin('f', 20);
  const b = u.begin('f', 20);
  assert.notEqual(a.sessionId, b.sessionId);
  u.put(a.sessionId, 0, 'x');
  u.put(b.sessionId, 1, 'y');
  assert.deepEqual(u.progress(a.sessionId).missing, [1]);
  assert.deepEqual(u.progress(b.sessionId).missing, [0]);
  u.put(a.sessionId, 1, 'y');
  assert.equal(u.finish(a.sessionId).ok, true);
  // 后到者直接复用已合并的结果
  assert.equal(u.finish(b.sessionId).ok, true);
});
test('粗筛：大小加修改时间命中才算哈希，误判只会多算哈希', () => {
  const u = createUpload({ chunkSize: 10 });
  assert.equal(u.preflight(10, 111).maybe, false);
  const { sessionId } = u.begin('f', 10, 111);
  u.put(sessionId, 0, 'x'); u.finish(sessionId);
  assert.equal(u.preflight(10, 111).maybe, true);
  assert.equal(u.preflight(10, 999).maybe, false); // mtime 不符，漏判方向安全
  assert.equal(u.preflight(20, 111).maybe, false);
});
test('分片大小是文件大小的纯函数：重传划分一致', () => {
  const GB = 1024 ** 3;
  assert.equal(chunkSizeFor(2 * GB), 32 * 1024 ** 2);
  assert.equal(chunkSizeFor(2 * GB), chunkSizeFor(2 * GB));
  assert.equal(chunkSizeFor(100 * 1024 ** 2), 8 * 1024 ** 2);
  assert.equal(chunkSizeFor(8 * GB), 64 * 1024 ** 2);
  const u = createUpload();
  const a = u.begin('f', 2 * GB);
  const b = u.begin('f', 2 * GB);
  assert.equal(a.chunkSize, b.chunkSize);
  assert.equal(a.chunks, 64);
});
