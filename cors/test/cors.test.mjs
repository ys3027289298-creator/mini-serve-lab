
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchOrigin, headers, needsPreflight, validateConfig } from '../src/cors.mjs';

test('精确匹配', () => {
  assert.equal(matchOrigin('https://a.com', ['https://a.com']), true);
});
test('通配符全放', () => {
  assert.equal(matchOrigin('https://x.com', ['*']), true);
});
test('子域通配匹配一级', () => {
  assert.equal(matchOrigin('https://x.a.com', ['*.a.com']), true);
});
test('子域通配不匹配裸域', () => {
  assert.equal(matchOrigin('https://a.com', ['*.a.com']), false);
});
test('子域通配不匹配多级', () => {
  assert.equal(matchOrigin('https://x.y.a.com', ['*.a.com']), false);
});
test('不在列表不匹配', () => {
  assert.equal(matchOrigin('https://b.com', ['https://a.com']), false);
});
test('空来源不匹配', () => {
  assert.equal(matchOrigin(null, ['*']), false);
});

test('匹配时给头', () => {
  const h = headers('https://a.com', { allowed: ['https://a.com'] });
  assert.equal(h['access-control-allow-origin'], 'https://a.com');
});
test('不匹配返回空头', () => {
  assert.deepEqual(headers('https://b.com', { allowed: ['https://a.com'] }), {});
});
test('带凭据时回显来源', () => {
  const h = headers('https://a.com', { allowed: ['https://a.com'], credentials: true });
  assert.equal(h['access-control-allow-credentials'], 'true');
});
test('带凭据时不给 max-age', () => {
  const h = headers('https://a.com', { allowed: ['https://a.com'], credentials: true });
  assert.equal(h['access-control-max-age'], undefined);
});

test('简单请求不需要预检', () => {
  assert.equal(needsPreflight('GET', ['accept']), false);
});
test('PUT 需要预检', () => {
  assert.equal(needsPreflight('PUT', []), true);
});
test('自定义头需要预检', () => {
  assert.equal(needsPreflight('GET', ['x-token']), true);
});

test('凭据加通配符配置非法', () => {
  assert.equal(validateConfig({ allowed: ['*'], credentials: true }).reason, 'wildcard_with_credentials');
});
test('正常配置合法', () => {
  assert.equal(validateConfig({ allowed: ['https://a.com'], credentials: true }).ok, true);
});
