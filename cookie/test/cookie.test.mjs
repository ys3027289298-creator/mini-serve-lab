
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serialize, parse, validatePrefix, remove } from '../src/cookie.mjs';

test('基本序列化', () => {
  assert.equal(serialize('a', 'b'), 'a=b');
});
test('值被编码', () => {
  assert.ok(serialize('a', 'x y').includes('x%20y'));
});
test('属性齐全', () => {
  const s = serialize('a', 'b', { maxAge: 60, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
  for (const k of ['Max-Age=60', 'Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax']) assert.ok(s.includes(k));
});
test('解析多个', () => {
  assert.deepEqual(parse('a=1; b=2'), { a: '1', b: '2' });
});
test('解码值', () => {
  assert.equal(parse('a=x%20y').a, 'x y');
});
test('无等号的跳过', () => {
  assert.deepEqual(parse('flag; a=1'), { a: '1' });
});
test('重复键取先出现的', () => {
  assert.equal(parse('a=1; a=2').a, '1');
});
test('Secure 前缀必须带 secure', () => {
  assert.equal(validatePrefix('__Secure-x', {}).reason, 'need_secure');
});
test('Host 前缀不能带 domain', () => {
  assert.equal(validatePrefix('__Host-x', { secure: true, domain: 'a.com' }).reason, 'no_domain');
});
test('Host 前缀 path 必须是根', () => {
  assert.equal(validatePrefix('__Host-x', { secure: true, path: '/a' }).reason, 'path_must_be_root');
});
test('合法前缀通过', () => {
  assert.equal(validatePrefix('__Host-x', { secure: true, path: '/' }).ok, true);
});
test('删除设 maxAge 0', () => {
  assert.ok(remove('a', { path: '/' }).includes('Max-Age=0'));
});
