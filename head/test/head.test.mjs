
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { respond, contentLength, allow, isSafe, canShortCircuit, shortCircuit, handleHead } from '../src/head.mjs';

const get = { status: 200, headers: { 'content-type': 'text/plain' }, body: 'hello' };
test('GET 返回体', () => {
  assert.equal(respond('GET', get).body, 'hello');
});
test('HEAD 不返回体', () => {
  assert.equal(respond('HEAD', get).body, '');
});
test('HEAD 保留状态码', () => {
  assert.equal(respond('HEAD', get).status, 200);
});
test('HEAD 保留头', () => {
  assert.deepEqual(respond('HEAD', get).headers, get.headers);
});
test('长度按字节算', () => {
  assert.equal(contentLength('中'), 3);
});
test('空体长度为零', () => {
  assert.equal(contentLength(''), 0);
});
test('有 GET 就自动有 HEAD', () => {
  assert.deepEqual(allow(['get']), ['GET', 'HEAD']);
});
test('已有 HEAD 不重复', () => {
  assert.deepEqual(allow(['GET', 'HEAD']), ['GET', 'HEAD']);
});
test('只有 POST 时不加 HEAD', () => {
  assert.deepEqual(allow(['POST']), ['POST']);
});
test('HEAD 是安全方法', () => {
  assert.equal(isSafe('HEAD'), true);
});
test('POST 不是安全方法', () => {
  assert.equal(isSafe('POST'), false);
});

test('只有 HEAD 可以短路', () => {
  assert.equal(canShortCircuit('head'), true);
  assert.equal(canShortCircuit('GET'), false);
  assert.equal(canShortCircuit('POST'), false);
});

test('短路响应没有体但带内容长度', () => {
  const res = shortCircuit({ status: 200, headers: { 'content-type': 'text/plain' }, size: 128 });
  assert.equal(res.body, '');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-length'], '128');
});

test('已有 content-length 不被 size 覆盖', () => {
  const res = shortCircuit({ headers: { 'Content-Length': '9' }, size: 128 });
  assert.equal(res.headers['Content-Length'], '9');
  assert.equal(res.headers['content-length'], undefined);
});

test('无 size 时不凭空加长度头', () => {
  const res = shortCircuit({ headers: {} });
  assert.deepEqual(res.headers, {});
  assert.equal(res.status, 200);
});

test('HEAD 在 guards 通过后短路，不跑业务逻辑', async () => {
  const calls = { guard: 0, headMeta: 0, get: 0 };
  const guards = [() => { calls.guard++; }];
  const res = await handleHead('HEAD', {
    guards,
    headMeta: () => { calls.headMeta++; return { size: 5 }; },
    get: () => { calls.get++; return { body: 'hello' }; },
  });
  assert.deepEqual(calls, { guard: 1, headMeta: 1, get: 0 });
  assert.equal(res.body, '');
  assert.equal(res.headers['content-length'], '5');
});

test('guard 抛错时短路不发生，资源存在性不泄露', async () => {
  const calls = { headMeta: 0, get: 0 };
  await assert.rejects(
    handleHead('HEAD', {
      guards: [() => { throw new Error('forbidden'); }],
      headMeta: () => { calls.headMeta++; return {}; },
      get: () => { calls.get++; return {}; },
    }),
    /forbidden/,
  );
  assert.deepEqual(calls, { headMeta: 0, get: 0 });
});

test('GET 走完整业务逻辑，不进短路', async () => {
  const calls = { headMeta: 0, get: 0 };
  const full = { status: 200, headers: {}, body: 'hello' };
  const res = await handleHead('GET', {
    headMeta: () => { calls.headMeta++; return {}; },
    get: () => { calls.get++; return full; },
  });
  assert.deepEqual(calls, { headMeta: 0, get: 1 });
  assert.equal(res, full);
});
