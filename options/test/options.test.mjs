
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preflight, actual } from '../src/options.mjs';

const cfg = { origins: ['https://a.com'], methods: ['GET', 'POST'], headers: ['content-type'] };
test('允许的来源通过', () => {
  assert.equal(preflight({ origin: 'https://a.com', method: 'GET' }, cfg).ok, true);
});
test('不允许的来源被拒', () => {
  assert.equal(preflight({ origin: 'https://b.com', method: 'GET' }, cfg).reason, 'origin_not_allowed');
});
test('不允许的方法被拒', () => {
  assert.equal(preflight({ origin: 'https://a.com', method: 'DELETE' }, cfg).reason, 'method_not_allowed');
});
test('回显允许的方法', () => {
  const r = preflight({ origin: 'https://a.com', method: 'GET' }, cfg);
  assert.ok(r.headers['access-control-allow-methods'].includes('POST'));
});
test('预检可缓存', () => {
  const r = preflight({ origin: 'https://a.com', method: 'GET' }, cfg);
  assert.equal(r.headers['access-control-max-age'], '600');
});
test('带凭据时不能用星号', () => {
  const r = preflight({ origin: 'https://a.com', method: 'GET' },
    { origins: ['*'], methods: ['GET'], credentials: true });
  assert.equal(r.headers['access-control-allow-origin'], 'https://a.com');
});
test('实际请求回显来源', () => {
  assert.equal(actual({ origin: 'https://a.com' }, cfg)['access-control-allow-origin'], 'https://a.com');
});
test('不在白名单返回空', () => {
  assert.deepEqual(actual({ origin: 'https://b.com' }, cfg), {});
});
test('实际请求带 vary', () => {
  assert.equal(actual({ origin: 'https://a.com' }, cfg).vary, 'Origin');
});
