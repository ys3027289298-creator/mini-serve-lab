
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, best, splitParams, hasCharset } from '../src/contenttype.mjs';

test('解析单个类型', () => {
  assert.equal(parse('application/json')[0].type, 'application/json');
});
test('默认质量值为一', () => {
  assert.equal(parse('application/json')[0].q, 1);
});
test('解析质量值', () => {
  assert.equal(parse('text/html;q=0.5')[0].q, 0.5);
});
test('多个类型', () => {
  assert.equal(parse('a/b, c/d').length, 2);
});
test('按质量值选最高', () => {
  assert.equal(best('a/b;q=0.5, c/d;q=0.9', ['a/b', 'c/d']), 'c/d');
});
test('通配匹配任意', () => {
  assert.equal(best('*/*', ['x/y']), 'x/y');
});
test('子类通配匹配', () => {
  assert.equal(best('text/*', ['image/png', 'text/html']), 'text/html');
});
test('无匹配用兜底', () => {
  assert.equal(best('a/b', ['c/d'], 'x/y'), 'x/y');
});
test('零质量被跳过', () => {
  assert.equal(best('a/b;q=0', ['a/b'], 'z'), 'z');
});
test('参数与类型分开', () => {
  const r = splitParams('text/html; charset=utf-8');
  assert.equal(r.params.charset, 'utf-8');
});
test('类型归一为小写', () => {
  assert.equal(splitParams('TEXT/HTML').type, 'text/html');
});
test('字符集匹配置为真', () => {
  assert.equal(hasCharset('text/html; charset=utf-8'), true);
});
test('字符集不同为假', () => {
  assert.equal(hasCharset('text/html; charset=gbk'), false);
});
