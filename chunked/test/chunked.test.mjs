
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, parse, chunkSize, hasTerminator } from '../src/chunked.mjs';

test('编码带十六进制长度', () => {
  assert.ok(encode(['abc']).startsWith('3\r\nabc'));
});
test('编码以零块结束', () => {
  assert.ok(encode(['abc']).endsWith('0\r\n\r\n'));
});
test('解析还原内容', () => {
  assert.deepEqual(parse(encode(['ab', 'cde'])), ['ab', 'cde']);
});
test('解析空体返回空', () => {
  assert.deepEqual(parse(''), []);
});
test('多字节字符按字节算长度', () => {
  const b = encode(['中']);
  assert.ok(b.startsWith('3\r\n'));
});
test('块大小有下限', () => {
  assert.equal(chunkSize(1), 8192);
});
test('块大小有上限', () => {
  assert.equal(chunkSize(1e9), 65536);
});
test('中等按八分之一', () => {
  assert.equal(chunkSize(64000), 8192);
});
test('有结束标记', () => {
  assert.equal(hasTerminator('3\r\nabc\r\n0\r\n\r\n'), true);
});
test('缺结束标记', () => {
  assert.equal(hasTerminator('3\r\nabc\r\n'), false);
});
