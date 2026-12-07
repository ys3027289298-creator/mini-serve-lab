
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildResponse, negotiateAccept, assertContentTypeConsistent,
  verifyEgress, assertEgress, assertJsonSuccess, decodeResponse,
  JSON_TYPE, TEXT_TYPE, SUPPORTED_TYPES, STATUS_UNSUPPORTED_MEDIA_TYPE,
  EgressAssertionError,
} from '../src/egress.mjs';
import { convertLegacyRows } from '../../charset/src/charset.mjs';
import { baseType } from '../../contenttype/src/contenttype.mjs';

const GBK_ZHONGWEN = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]);       // 中文
const GBK_REFUND = Buffer.from([0xCD, 0xCB, 0xBF, 0xEE, 0xB3, 0xC9, 0xB9, 0xA6]); // 退款成功

function bigPayload() {
  return {
    version: 'v2.3.1',
    items: Array.from({ length: 500 }, (_, i) => ({
      id: i,
      name: `商品名称${i}`,
      desc: '这是一段重复的中文描述，用来让 gzip 有足够的压缩空间'.repeat(3),
    })),
  };
}

// 模拟客户端：只在声明 JSON 时才走 JSON 解析，其余按文本读；415 直接看状态码
function clientRead(res) {
  if (res.status === 415) return { kind: 'rejected', status: 415, allow: res.headers.allow };
  const bytes = decodeResponse(res);
  const ct = res.headers['content-type'] || '';
  if (baseType(ct) === JSON_TYPE) return { kind: 'json', value: JSON.parse(bytes.toString('utf8')) };
  return { kind: 'text', value: bytes.toString('utf8') };
}

test('常量与约定', () => {
  assert.equal(JSON_TYPE, 'application/json');
  assert.equal(TEXT_TYPE, 'text/plain');
  assert.deepEqual(SUPPORTED_TYPES, ['application/json', 'text/plain']);
  assert.equal(STATUS_UNSUPPORTED_MEDIA_TYPE, 415);
});

test('JSON 成功响应：类型、字符集、长度全部自洽', () => {
  const res = buildResponse({ json: { code: 0, version: 'v2.3.1' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.encoding, 'identity');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.deepEqual(JSON.parse(res.body.toString('utf8')), { code: 0, version: 'v2.3.1' });
  assert.deepEqual(verifyEgress(res), { ok: true, errors: [] });
});

test('纯文本出错分支：类型跟着实际内容走，不再冒充 JSON（闪退根因修复）', () => {
  const res = buildResponse({ text: 'upstream timeout: db unavailable' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
  assert.ok(!res.headers['content-type'].includes('application/json'));
  assert.equal(res.body.toString('utf8'), 'upstream timeout: db unavailable');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.ok(verifyEgress(res).ok);
  // 客户端按文本读取，不再把第一个字符丢给 JSON 解析器
  const client = clientRead(res);
  assert.equal(client.kind, 'text');
  assert.match(client.value, /upstream timeout/);
});

test('旧故障形态（文本体 + JSON 头）被出口断言当场拦下', () => {
  const textBody = Buffer.from('服务内部错误', 'utf8');
  assert.throws(
    () => assertContentTypeConsistent(textBody, 'application/json; charset=utf-8'),
    EgressAssertionError,
  );
  try {
    assertContentTypeConsistent(textBody, 'application/json');
    assert.fail('应当抛错');
  } catch (err) {
    assert.match(err.message, /不是合法 JSON/);
    assert.match(err.message, /首字节 0xe6/); // 「服」的 UTF-8 首字节
  }
  // 对照：真正的 JSON 体通过
  assert.equal(assertContentTypeConsistent(Buffer.from('{"a":1}'), 'application/json'), true);
});

test('negotiateAccept：常见 Accept 选择', () => {
  assert.equal(negotiateAccept('application/json, text/plain').type, 'application/json');
  assert.equal(negotiateAccept('text/plain').type, 'text/plain');
  assert.equal(negotiateAccept('*/*').type, 'application/json');
  assert.equal(negotiateAccept('').type, 'application/json'); // 无头取默认
  assert.equal(negotiateAccept('application/json;q=0.1, text/plain;q=0.9').type, 'text/plain');
  assert.equal(negotiateAccept('text/plain;q=0.9, application/json;q=1').type, 'application/json');
});

test('negotiateAccept：不支持的类型给 415 与 Allow', () => {
  const r = negotiateAccept('application/xml');
  assert.equal(r.ok, false);
  assert.equal(r.status, 415);
  assert.equal(r.headers.allow, 'application/json, text/plain');
  assert.equal(r.headers.vary, 'accept');
  // q=0 视为拒绝
  assert.equal(negotiateAccept('application/json;q=0').ok, false);
  // 自定义可产出列表
  const r2 = negotiateAccept('application/xml', ['text/plain']);
  assert.equal(r2.status, 415);
  assert.equal(r2.headers.allow, 'text/plain');
});

test('协商驱动渲染：Accept 决定序列化方式与响应类型', () => {
  const jsonRes = buildResponse({
    accept: 'application/json, text/plain',
    representations: { 'application/json': { ok: 1 }, 'text/plain': 'ok text' },
  });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(jsonRes.headers.vary, 'accept');
  assert.deepEqual(JSON.parse(jsonRes.body.toString()), { ok: 1 });

  const textRes = buildResponse({
    accept: 'text/plain',
    representations: { 'application/json': { ok: 1 }, 'text/plain': '纯文本错误分支' },
  });
  assert.equal(textRes.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(textRes.body.toString('utf8'), '纯文本错误分支');
  assert.ok(verifyEgress(textRes).ok);

  const qRes = buildResponse({
    accept: 'application/json;q=0.1, text/plain;q=0.9',
    representations: { 'application/json': { ok: 1 }, 'text/plain': '按质量值选文本' },
  });
  assert.equal(qRes.headers['content-type'], 'text/plain; charset=utf-8');
});

test('Accept 无法满足：buildResponse 直接返回 415 + Allow，不再回退 200', () => {
  const res = buildResponse({ accept: 'application/xml', json: { should: 'not be served' } });
  assert.equal(res.status, 415);
  assert.equal(res.headers.allow, 'application/json, text/plain');
  assert.equal(res.headers.vary, 'accept');
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.ok(verifyEgress(res).ok, '415 响应自身也要满足出口不变量');
  const payload = JSON.parse(decodeResponse(res).toString('utf8'));
  assert.equal(payload.error, 'unsupported_media_type');
  assert.deepEqual(payload.allow, SUPPORTED_TYPES);
  // 客户端拿到 415 就不会闷头解析
  const client = clientRead(res);
  assert.equal(client.kind, 'rejected');
  assert.equal(client.status, 415);
});

test('压缩链路：gzip 后 Content-Length 跟随真实压缩字节，客户端解压还原', () => {
  const data = bigPayload();
  const res = buildResponse({ json: data, acceptEncoding: 'gzip' });
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers.vary, 'accept-encoding');
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.ok(res.body.length < Buffer.byteLength(JSON.stringify(data)) * 0.5);
  assert.ok(verifyEgress(res).ok);
  const client = clientRead(res);
  assert.equal(client.kind, 'json');
  assert.deepEqual(client.value, data);
});

test('小响应低于 1024 阈值不压缩', () => {
  const res = buildResponse({ json: { ok: true }, acceptEncoding: 'gzip' });
  assert.equal(res.encoding, 'identity');
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(res.headers['content-length'], String(res.body.length));
  assert.deepEqual(JSON.parse(decodeResponse(res).toString()), { ok: true });
});

test('chunked 策略：不声明 Content-Length，分帧 + gzip 往返正确', () => {
  const data = bigPayload();
  const res = buildResponse({ json: data, acceptEncoding: 'gzip', chunked: true });
  assert.equal(res.headers['transfer-encoding'], 'chunked');
  assert.equal(res.headers['content-length'], undefined);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.ok(verifyEgress(res).ok);
  const client = clientRead(res);
  assert.equal(client.kind, 'json');
  assert.deepEqual(client.value, data);
});

test('字符集链路：GBK 历史行转码后经出口 utf-8 正常返回中文', () => {
  const rows = [
    { id: 1, title: GBK_ZHONGWEN },
    { id: 2, title: GBK_REFUND },
  ];
  const { rows: clean } = convertLegacyRows(rows, ['title']);
  const res = buildResponse({
    json: { rows: clean },
    accept: 'application/json, text/plain',
    acceptEncoding: 'gzip',
  });
  assert.ok(verifyEgress(res).ok);
  const parsed = clientRead(res).value;
  assert.equal(parsed.rows[0].title, '中文');
  assert.equal(parsed.rows[1].title, '退款成功');
});

test('老代码把 GBK 字节当 utf-8 写出会被出口断言拦截', () => {
  assert.throws(
    () => buildResponse({ body: GBK_ZHONGWEN, contentType: 'text/plain; charset=utf-8' }),
    /不是合法 UTF-8/,
  );
});

test('网关/调用方追加头保留并小写归一', () => {
  const res = buildResponse({ json: { a: 1 }, headers: { 'X-Gateway': 'edge-1', Via: '1.1 gateway' } });
  assert.equal(res.headers['x-gateway'], 'edge-1');
  assert.equal(res.headers.via, '1.1 gateway');
  assert.ok(verifyEgress(res).ok);
});

test('assertEgress 放行正常响应、汇总失败', () => {
  assert.equal(assertEgress(buildResponse({ text: 'ok' })).status, 200);
  const bad = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('not json'),
    payload: Buffer.from('not json'),
  };
  assert.throws(() => assertEgress(bad), EgressAssertionError);
  const report = verifyEgress(bad);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => /不是合法 JSON/.test(e)));
  assert.ok(report.errors.some((e) => /charset=utf-8/.test(e)));
});

test('assertJsonSuccess：200 + JSON 守卫', () => {
  const ok = buildResponse({ json: { a: 1 } });
  assert.equal(assertJsonSuccess(ok).status, 200);
  // 415 不算 JSON 成功
  const rejected = buildResponse({ accept: 'application/xml', json: { a: 1 } });
  assert.throws(() => assertJsonSuccess(rejected), /应为状态 200/);
  // 200 但实际是纯文本分支，不能过 JSON 守卫
  const textBranch = buildResponse({ text: 'err' });
  assert.throws(() => assertJsonSuccess(textBranch), /Content-Type 应为 application\/json/);
});

test('完整事故回放：同一个 v2.3.1 接口的成功 JSON 与出错纯文本分支都不再闪退', () => {
  // 接口 v2.3.1：默认返回 JSON；库存失败的出错分支返回纯文本。
  // 统一出口保证两个分支的头都跟实际内容一致。
  function v231Handler({ branch, accept, acceptEncoding }) {
    if (branch === 'ok') {
      return buildResponse({
        json: { version: 'v2.3.1', orders: [{ id: 'o1', amount: 99 }] },
        accept, acceptEncoding,
      });
    }
    return buildResponse({
      text: 'HTTP 500: 库存服务暂时不可用',
      accept, acceptEncoding,
    });
  }

  const ok = v231Handler({ branch: 'ok', accept: 'application/json, text/plain', acceptEncoding: 'gzip' });
  const okClient = clientRead(ok);
  assert.equal(okClient.kind, 'json');
  assert.equal(okClient.value.version, 'v2.3.1');
  assert.deepEqual(okClient.value.orders, [{ id: 'o1', amount: 99 }]);
  assert.ok(verifyEgress(ok).ok);

  const err = v231Handler({ branch: 'error', accept: 'application/json, text/plain', acceptEncoding: 'gzip' });
  const errClient = clientRead(err);
  assert.equal(errClient.kind, 'text');
  assert.match(errClient.value, /库存服务暂时不可用/);
  assert.equal(err.headers['content-type'], 'text/plain; charset=utf-8');
  assert.ok(verifyEgress(err).ok);

  // 客户端只声明服务不产出的类型 -> 415 + Allow，客户端不再闷头解析
  const blocked = buildResponse({ text: 'x', accept: 'application/soap+xml' });
  assert.equal(blocked.status, 415);
  assert.equal(blocked.headers.allow, 'application/json, text/plain');
  assert.equal(clientRead(blocked).kind, 'rejected');
});
