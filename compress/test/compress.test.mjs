
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  pickEncoding, ratioFor, compressedSize, chunkPlan,
  shouldCompressType, parseAcceptEncoding, negotiateEncoding,
  actualRatio, compressResponse, lengthHeadersFor, headersForCompression,
  cacheKey, variantKey, withVary, redundancy, pickLevel, chooseCompressionPlacement,
} from '../src/compress.mjs';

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

// ---- 按内容类型跳过：看响应头类型，不看扩展名 ----
test('图片、音视频、压缩包按 Content-Type 跳过', () => {
  for (const t of [
    'image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'audio/mpeg',
    'application/zip', 'application/gzip', 'application/x-7z-compressed',
    'application/pdf', 'application/vnd.android.package-archive',
  ]) {
    assert.equal(shouldCompressType(t), false, t);
  }
});
test('文本与普通 JSON 可以压', () => {
  for (const t of ['text/html; charset=utf-8', 'application/json', 'text/css', 'image/svg+xml']) {
    assert.equal(shouldCompressType(t), true, t);
  }
});
test('类型判断不受文件扩展名影响', () => {
  // 同一个 .png 名字，头说 JSON 就按 JSON 处理；反过来也一样
  assert.equal(shouldCompressType('application/json'), true);
  assert.equal(shouldCompressType('image/png'), false);
});

// ---- 内容协商 ----
test('解析 Accept-Encoding 的 q 值', () => {
  assert.deepEqual(parseAcceptEncoding('gzip;q=0.5, br;q=1'), [
    { encoding: 'gzip', q: 0.5 },
    { encoding: 'br', q: 1 },
  ]);
});
test('q 值高的算法优先', () => {
  assert.equal(negotiateEncoding('gzip;q=0.9, br;q=0.5'), 'gzip');
  assert.equal(negotiateEncoding('br, gzip'), 'br');
});
test('q=0 表示拒绝该编码', () => {
  assert.equal(negotiateEncoding('gzip;q=0, br;q=0'), 'identity');
});

// ---- 实测压缩比与回退 ----
test('压缩比公式：压缩后体积 = 原始 × 比值', () => {
  assert.equal(actualRatio(1000, 300), 0.3);
  assert.ok(actualRatio(5000, 5023) > 1);
});
test('高熵数据实测比值 >=1 时回退为不压', () => {
  const random = Buffer.from(Array.from({ length: 5000 }, () => Math.floor(Math.random() * 256)));
  const r = compressResponse(random, { type: 'application/octet-stream', accept: 'gzip', minBytes: 0 });
  assert.equal(r.compressed, false);
  assert.equal(r.encoding, 'identity');
  assert.ok(r.body.equals(random));
});
test('JSON 内嵌 base64 图片：类型层不拦，由实测压缩比兜底', () => {
  const b64 = Buffer.from(Array.from({ length: 4000 }, () => Math.floor(Math.random() * 256))).toString('base64');
  const json = JSON.stringify({ name: 'x', image: b64 });
  // base64 只剩 64 种字符，gzip 仍有少量收益，类型层不会拦它
  assert.equal(shouldCompressType('application/json'), true);
  const r = compressResponse(json, { type: 'application/json', accept: 'gzip', minBytes: 0 });
  // 收益明显低于纯文本（base64 已消除大部分冗余）
  const plainText = 'the quick brown fox\n'.repeat(300);
  const rt = compressResponse(plainText, { type: 'text/plain', accept: 'gzip', minBytes: 0 });
  assert.ok(r.ratio > rt.ratio);
});
test('已压缩图片以二进制直出时，实测比值 >=1 回退不压', () => {
  // 真正的「已经压过的内容」场景：png/zip 字节流，没有 base64 这层可压的文本外壳
  const pngLike = Buffer.from(Array.from({ length: 5000 }, () => Math.floor(Math.random() * 256)));
  const r = compressResponse(pngLike, { type: 'image/png', accept: 'gzip', minBytes: 0 });
  assert.equal(r.compressed, false);
  assert.equal(r.encoding, 'identity');
  assert.ok(r.body.equals(pngLike));
});
test('文本响应正常压缩且可还原', () => {
  const text = 'the quick brown fox jumps over the lazy dog\n'.repeat(200);
  const r = compressResponse(text, { type: 'text/plain', accept: 'gzip' });
  assert.equal(r.compressed, true);
  assert.equal(r.encoding, 'gzip');
  assert.ok(r.body.length < text.length);
  assert.equal(zlib.gunzipSync(r.body).toString(), text);
});

// ---- 确定性：同一份响应压两次输出完全一致 ----
test('同一响应重复压缩字节一致', () => {
  const text = 'deterministic compression output\n'.repeat(100);
  const a = compressResponse(text, { type: 'text/plain', accept: 'gzip', minBytes: 0 });
  const b = compressResponse(text, { type: 'text/plain', accept: 'gzip', minBytes: 0 });
  assert.ok(a.body.equals(b.body));
  const c = compressResponse(text, { type: 'text/plain', accept: 'br', minBytes: 0 });
  const d = compressResponse(text, { type: 'text/plain', accept: 'br', minBytes: 0 });
  assert.ok(c.body.equals(d.body));
});

// ---- 长度头：分块与重算长度两条路不能混 ----
test('分块模式删除 content-length', () => {
  const h = lengthHeadersFor('chunked', 300);
  assert.equal(h['transfer-encoding'], 'chunked');
  assert.equal(h['content-length'], null);
});
test('长度模式压完重算，长度等于压缩后字节数', () => {
  const h = lengthHeadersFor('length', 300);
  assert.equal(h['content-length'], '300');
  assert.equal(h['transfer-encoding'], null);
});
test('压缩响应头与压缩结果自洽，且带 Vary', () => {
  const text = 'header consistency check\n'.repeat(100);
  const r = compressResponse(text, { type: 'text/plain', accept: 'gzip', minBytes: 0 });
  const h = headersForCompression(r, { mode: 'length' });
  assert.equal(h['content-encoding'], 'gzip');
  assert.equal(h['content-length'], String(r.body.length));
  assert.equal(h.vary, 'Accept-Encoding');
  const h2 = headersForCompression(r, { mode: 'chunked' });
  assert.equal(h2['transfer-encoding'], 'chunked');
  assert.equal(h2['content-length'], null);
});
test('未压缩响应不挂 content-encoding', () => {
  const r = compressResponse(Buffer.from(Array.from({ length: 3000 }, () => Math.floor(Math.random() * 256))),
    { type: 'application/octet-stream', accept: 'gzip', minBytes: 0 });
  const h = headersForCompression(r);
  assert.equal(h['content-encoding'], undefined);
  assert.equal(h['content-length'], String(r.body.length));
});
test('未知传输模式报错，防止两条路混用', () => {
  assert.throws(() => lengthHeadersFor('mixed', 1), /unknown transfer mode/);
});

// ---- 缓存键带协商维度 ----
test('同一 URL 按协商能力分出不同缓存键', () => {
  const k1 = cacheKey('/api/data', 'gzip, br');
  const k2 = cacheKey('/api/data', undefined);
  assert.notEqual(k1, k2);
  assert.ok(k1.includes('_enc=gzip'));
  assert.ok(k2.includes('_enc=identity'));
});
test('q 值相同时按客户端声明顺序选算法', () => {
  assert.equal(negotiateEncoding('gzip, br'), 'gzip');
  assert.equal(negotiateEncoding('br, gzip'), 'br');
});
test('协商能力相同则缓存键相同（命中同一份）', () => {
  assert.equal(cacheKey('/api/data', 'br,gzip'), cacheKey('/api/data', 'br, gzip'));
});
test('带查询串的 URL 拼键不破坏参数', () => {
  assert.ok(cacheKey('/api?a=1', 'gzip').startsWith('/api?a=1&_enc='));
});
test('variantKey 可拼进既有缓存基础设施', () => {
  assert.equal(variantKey('user:1', 'gzip'), 'user:1#enc=gzip');
});
test('withVary 幂等且不覆盖已有 Vary 字段', () => {
  assert.equal(withVary().vary, 'Accept-Encoding');
  const twice = withVary(withVary());
  assert.equal(twice.vary, 'Accept-Encoding');
  assert.equal(withVary({ vary: 'Cookie' }).vary, 'Cookie, Accept-Encoding');
});

// ---- 级别按重复度选 ----
test('重复度高的文本冗余度高、随机数据接近 0', () => {
  const text = 'repeated pattern repeated pattern\n'.repeat(200);
  const random = Buffer.from(Array.from({ length: 4000 }, () => Math.floor(Math.random() * 256)));
  assert.ok(redundancy(text) > 0.4);
  assert.ok(redundancy(random) < 0.15);
});
test('低重复度选低级别，高重复度才上高级别', () => {
  const random = Buffer.from(Array.from({ length: 4000 }, () => Math.floor(Math.random() * 256)));
  const text = 'repeated pattern repeated pattern\n'.repeat(200);
  assert.ok(pickLevel(random, 'gzip').level < pickLevel(text, 'gzip').level);
  assert.ok(pickLevel(text, 'br').level === 11);
  assert.ok(pickLevel(random, 'br').level <= 4);
});

// ---- 压缩位置按 CPU 与可定制程度排序 ----
test('看重定制时选应用内，看重省 CPU 时选代理', () => {
  const needCustom = chooseCompressionPlacement({ weights: { cpu: 1, customization: 3 } });
  assert.equal(needCustom.choice, 'app');
  const needCpu = chooseCompressionPlacement({ weights: { cpu: 3, customization: 1 } });
  assert.equal(needCpu.choice, 'proxy');
});
test('两个方案各自给出 CPU 与定制程度得分', () => {
  const r = chooseCompressionPlacement();
  assert.ok('score' in r.app && 'cpuCost' in r.app && 'customization' in r.app);
  assert.ok('score' in r.proxy && 'cpuCost' in r.proxy && 'customization' in r.proxy);
});
