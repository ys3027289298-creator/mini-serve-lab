
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { pickEncoding, ratioFor, compressedSize, chunkPlan, compressBytes, applyCompression, lengthMismatch } from '../src/compress.mjs';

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

// —— 事故修复：gzip 之后 Content-Length 必须改成压缩后长度 ——
function bigJsonBytes() {
  const payload = {
    version: 'v2.3.1',
    items: Array.from({ length: 400 }, (_, i) => ({
      id: i,
      name: `商品名称${i}`,
      desc: '这是一段重复的中文描述，用来让 gzip 有足够的压缩空间',
      tags: ['热销', '包邮', '七天无理由'],
    })),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

test('真实 gzip 压缩可解压还原', () => {
  const original = bigJsonBytes();
  const gz = compressBytes(original, 'gzip');
  assert.ok(Buffer.isBuffer(gz));
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b); // gzip 魔数
  assert.ok(gz.length < original.length * 0.5, `压缩后应明显变小：${gz.length} vs ${original.length}`);
  assert.deepEqual(zlib.gunzipSync(gz), original);
});

test('br/deflate 也能往返', () => {
  const original = bigJsonBytes();
  assert.deepEqual(zlib.brotliDecompressSync(compressBytes(original, 'br')), original);
  assert.deepEqual(zlib.inflateSync(compressBytes(original, 'deflate')), original);
});

test('identity/none 原样返回', () => {
  const b = Buffer.from('hello');
  assert.equal(compressBytes(b, 'identity'), b);
  assert.equal(compressBytes(b, 'none'), b);
});

test('达到阈值且客户端接受 gzip：长度写成压缩后实际长度', () => {
  const original = bigJsonBytes(); // 远大于 1024
  const { headers, body, encoding } = applyCompression(
    { 'content-type': 'application/json; charset=utf-8' },
    original,
    'gzip',
    { minBytes: 1024 },
  );
  assert.equal(encoding, 'gzip');
  assert.equal(headers['content-encoding'], 'gzip');
  assert.equal(headers['content-length'], String(body.length));
  assert.notEqual(headers['content-length'], String(original.length)); // 不再是原长
  assert.equal(lengthMismatch(headers, body), null);
  // 客户端按声明长度读取，恰好读到完整 gzip，解压得到原内容
  const declared = Number(headers['content-length']);
  const read = body.subarray(0, declared);
  assert.deepEqual(zlib.gunzipSync(read), original);
});

test('低于 1024 阈值不压缩，长度等于原长', () => {
  const small = Buffer.from('{"ok":true}');
  const { headers, body, encoding } = applyCompression({}, small, 'gzip', { minBytes: 1024 });
  assert.equal(encoding, 'identity');
  assert.equal(headers['content-encoding'], undefined);
  assert.equal(headers['content-length'], String(small.length));
  assert.equal(body, small);
  assert.equal(lengthMismatch(headers, body), null);
});

test('客户端不接受压缩时不压缩', () => {
  const original = bigJsonBytes();
  const { headers, encoding } = applyCompression({}, original, 'identity', { minBytes: 1024 });
  assert.equal(encoding, 'identity');
  assert.equal(headers['content-length'], String(original.length));
});

test('复现事故：声明原长、实际发 gzip 字节 -> 长度断言抓到不一致', () => {
  const original = bigJsonBytes();
  const gz = compressBytes(original, 'gzip');
  // 旧实现：压缩了 body，但 Content-Length 还照未压缩长度写
  const buggyHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'content-encoding': 'gzip',
    'content-length': String(original.length),
  };
  const mismatch = lengthMismatch(buggyHeaders, gz);
  assert.ok(mismatch);
  assert.equal(mismatch.declared, original.length);
  assert.equal(mismatch.actual, gz.length);
  // 修复后
  const fixed = applyCompression(buggyHeaders, original, 'gzip', { minBytes: 1024 });
  assert.equal(lengthMismatch(fixed.headers, fixed.body), null);
});

test('chunked 响应不校验 content-length', () => {
  const gz = compressBytes(bigJsonBytes(), 'gzip');
  const mismatch = lengthMismatch({ 'transfer-encoding': 'chunked' }, gz);
  assert.equal(mismatch, null);
});

test('applyCompression 不修改入参 headers', () => {
  const input = { 'content-length': '999' };
  applyCompression(input, bigJsonBytes(), 'gzip');
  assert.equal(input['content-length'], '999');
  assert.equal(input['content-encoding'], undefined);
});
