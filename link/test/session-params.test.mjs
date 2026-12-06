import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSessionParam,
  stripPathSession,
  stripSessionParams,
  canonicalPublicUrl,
} from '../src/link.mjs';

test('识别常见会话参数名（大小写不敏感）', () => {
  for (const name of ['sid', 'SID', 'session', 'SessionID', 'JSESSIONID', 'jsessionid', 'PHPSESSID', 'connect.sid', 'session_id']) {
    assert.equal(isSessionParam(name), true, `${name} 应被识别为会话参数`);
  }
});

test('业务参数不是会话参数', () => {
  for (const name of ['page', 'per_page', 'cursor', 'limit', 'category', 'productId', 'sku', 'price']) {
    assert.equal(isSessionParam(name), false, `${name} 不应被剥离`);
  }
});

test('剥离查询串里的 sid，保留业务与分页参数', () => {
  const r = stripSessionParams('/products?sid=abc123&page=2&per_page=20&category=数码');
  assert.equal(r.removed.length, 1);
  assert.equal(r.removed[0].key, 'sid');
  assert.ok(r.url.includes('page=2'));
  assert.ok(r.url.includes('per_page=20'));
  assert.ok(r.url.includes(encodeURIComponent('数码')));
  assert.ok(!r.url.toLowerCase().includes('sid='));
});

test('多个会话参数与大小写混合都被剥离', () => {
  const r = stripSessionParams('https://shop.example/products?JSESSIONID=AAA&PHPSESSID=BBB&id=42');
  assert.equal(r.removed.length, 2);
  assert.equal(r.url, 'https://shop.example/products?id=42');
});

test('剥离路径矩阵会话段 ;jsessionid=', () => {
  assert.equal(stripPathSession('/products/123;jsessionid=ABCDEF'), '/products/123');
  assert.equal(stripPathSession('/products/123;JSESSIONID=abc;x=1'), '/products/123;x=1');
  // 普通路径不受影响
  assert.equal(stripPathSession('/products/123'), '/products/123');
});

test('比价站事故形态：会话参数混进路径后能还原为规范商品链接', () => {
  // 旧链接把会话标识放在路径矩阵段，比价站把它当成路径的一部分
  const r = stripSessionParams('/products/88;jsessionid=z9y8?sid=keep-out&cursor=cur123');
  assert.equal(r.pathname, '/products/88');
  assert.ok(r.url.startsWith('/products/88?'));
  assert.ok(r.url.includes('cursor=cur123'));
  assert.ok(!r.url.includes('jsessionid'));
  assert.ok(!r.url.includes('sid='));
});

test('canonicalPublicUrl 过滤误传入的会话参数并生成干净链接', () => {
  const url = canonicalPublicUrl('https://shop.example/products', {
    limit: 20,
    cursor: 'eyJ2Ijoy',
    sid: 'leaked-session',
    sessionId: 'leaked',
    category: '家电',
  });
  assert.ok(url.includes('limit=20'));
  assert.ok(url.includes('cursor=eyJ2Ijoy'));
  assert.ok(url.includes('category=' + encodeURIComponent('家电')));
  assert.ok(!/sid=/i.test(url));
  assert.ok(!/session/i.test(url));
});

test('canonicalPublicUrl 支持根相对 base 且保持相对', () => {
  const url = canonicalPublicUrl('/products', { page: 3 });
  assert.equal(url, '/products?page=3');
});

test('canonicalPublicUrl 清掉 base 自带的会话参数与矩阵段', () => {
  const url = canonicalPublicUrl('/products/7;jsessionid=zzz?sid=old', { limit: 10 });
  assert.equal(url, '/products/7?limit=10');
});

test('空值参数被忽略', () => {
  assert.equal(canonicalPublicUrl('/products', { cursor: null, category: '' }), '/products');
});
