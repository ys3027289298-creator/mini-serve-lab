
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, match, allows, best, explain } from '../src/allowlist.mjs';

test('解析去空白转小写', () => {
  assert.deepEqual(parse([' A.com ']), ['a.com']);
});
test('精确匹配', () => {
  assert.equal(match('a.com', 'a.com'), true);
});
test('段数不同不匹配', () => {
  assert.equal(match('a.com', 'b.a.com'), false);
});
test('通配匹配单段', () => {
  assert.equal(match('*.com', 'a.com'), true);
});
test('通配不跨段', () => {
  assert.equal(match('*.com', 'b.a.com'), false);
});
test('命中即允许', () => {
  assert.equal(allows(['a.com'], 'a.com').allowed, true);
});
test('未命中拒绝', () => {
  assert.equal(allows(['a.com'], 'b.com').allowed, false);
});
test('精确优先于通配', () => {
  assert.equal(best(['*.com', 'a.com'], 'a.com'), 'a.com');
});
test('无匹配返回 null', () => {
  assert.equal(best(['a.com'], 'b.org'), null);
});
test('显式拒绝能被识别', () => {
  assert.equal(explain(['a.com', '!b.com'], 'b.com').reason, 'explicit_deny');
});
test('不在名单与拒绝区分', () => {
  assert.equal(explain(['a.com'], 'c.com').reason, 'not_listed');
});
test('命中时允许', () => {
  assert.equal(explain(['a.com'], 'a.com').allowed, true);
});
