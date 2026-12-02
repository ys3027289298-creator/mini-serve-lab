
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpload } from '../src/upload.mjs';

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
  u.begin('f', 20);
  assert.equal(u.put('f', 0, 'aaaaaaaaaa').received, 1);
});
test('重复片被忽略', () => {
  const u = createUpload({ chunkSize: 10 });
  u.begin('f', 20);
  u.put('f', 0, 'x');
  assert.equal(u.put('f', 0, 'x').reason, 'duplicate');
});
test('越界片被拒', () => {
  const u = createUpload({ chunkSize: 10 });
  u.begin('f', 20);
  assert.equal(u.put('f', 5, 'x').reason, 'bad_index');
});
test('缺片不能合并', () => {
  const u = createUpload({ chunkSize: 10 });
  u.begin('f', 20);
  u.put('f', 0, 'x');
  const r = u.finish('f');
  assert.equal(r.reason, 'incomplete');
  assert.deepEqual(r.missing, [1]);
});
test('齐了可以合并', () => {
  const u = createUpload({ chunkSize: 10 });
  u.begin('f', 20);
  u.put('f', 0, 'x'); u.put('f', 1, 'y');
  assert.equal(u.finish('f').ok, true);
});
test('合并后可秒传', () => {
  const u = createUpload({ chunkSize: 10 });
  u.begin('f', 10); u.put('f', 0, 'x'); u.finish('f');
  const again = u.begin('f', 10);
  assert.equal(again.instant, true);
});
test('进度可查', () => {
  const u = createUpload({ chunkSize: 10 });
  u.begin('f', 30);
  u.put('f', 0, 'x');
  assert.equal(u.progress('f').ratio, 1 / 3);
});
test('无会话返回 null', () => {
  assert.equal(createUpload().progress('nope'), null);
});
