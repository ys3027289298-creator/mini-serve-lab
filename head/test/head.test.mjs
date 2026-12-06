
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { respond, contentLength, allow, isSafe } from '../src/head.mjs';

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
