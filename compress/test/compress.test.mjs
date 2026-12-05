
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickEncoding, ratioFor, compressedSize, chunkPlan } from '../src/compress.mjs';

test('小响应不压缩', () => {
  assert.equal(pickEncoding('gzip', { sizeBytes: 100 }), 'none');
});
test('优先 br', () => {
  assert.equal(pickEncoding('br, gzip', { sizeBytes: 2000 }), 'br');
});
test('退到 gzip', () => {
  assert.equal(pickEncoding('gzip, deflate', { sizeBytes: 2000 }), 'gzip');
});
test('不支持则压缩算法为空', () => {
  assert.equal(pickEncoding('', { sizeBytes: 2000 }), 'none');
});

test('文本压缩比高', () => {
  assert.ok(ratioFor('text/html', 'gzip') < 0.5);
});
test('图片不压缩', () => {
  assert.equal(ratioFor('image/png', 'gzip'), 1);
});
test('未知类型保守', () => {
  assert.ok(ratioFor('application/octet-stream', 'gzip') > 0.3);
});
test('无类型用基准值', () => {
  assert.equal(ratioFor(null, 'br'), 0.2);
});

test('压缩体积', () => {
  assert.equal(compressedSize(1000, 0.3), 300);
});
test('非法参数返回 -1', () => {
  assert.equal(compressedSize(-1, 0.3), -1);
});

test('分块覆盖全部字节', () => {
  assert.equal(chunkPlan(50000, { chunkBytes: 16384 }).reduce((a, b) => a + b, 0), 50000);
});
test('零字节返回空', () => {
  assert.deepEqual(chunkPlan(0), []);
});
test('最后一块是余数', () => {
  const c = chunkPlan(20000, { chunkBytes: 16384 });
  assert.equal(c[1], 20000 - 16384);
});
