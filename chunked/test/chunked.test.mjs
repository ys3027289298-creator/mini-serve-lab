
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, parse, chunkSize, hasTerminator, encodeBuffer, decodeBuffer } from '../src/chunked.mjs';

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

// —— Buffer 级分帧（chunked 替代错误 Content-Length 的兜底路径）——
test('Buffer 分帧长度按字节：单个中文是 3 字节', () => {
  const wire = encodeBuffer([Buffer.from('中', 'utf8')]);
  assert.ok(wire.subarray(0, 3).toString('ascii').startsWith('3\r\n'));
  assert.ok(wire.includes(Buffer.from('0\r\n\r\n', 'ascii')));
});

test('Buffer 分帧往返还原中文与多块', () => {
  const original = Buffer.from('中文abc订单', 'utf8');
  const wire = encodeBuffer([Buffer.from('中文', 'utf8'), Buffer.from('abc', 'utf8'), Buffer.from('订单', 'utf8')]);
  assert.deepEqual(decodeBuffer(wire), original);
});

test('Buffer 分帧对 gzip 二进制安全', () => {
  const gz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x01, 0x02, 0xff, 0x00, 0x9d]);
  assert.deepEqual(decodeBuffer(encodeBuffer([gz])), gz);
});

test('decodeBuffer 处理空帧', () => {
  assert.deepEqual(decodeBuffer(encodeBuffer([])), Buffer.alloc(0));
});

test('分帧线上字节带结束块', () => {
  const wire = encodeBuffer(Buffer.from('x'));
  assert.equal(wire.toString('latin1').endsWith('1\r\nx\r\n0\r\n\r\n'), true);
});
