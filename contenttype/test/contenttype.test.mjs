
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, best, splitParams, hasCharset, typeForFormat, withCharset, baseType, sameType, isJsonContentType } from '../src/contenttype.mjs';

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

// —— 事故修复：声明的类型必须和序列化方式一致 ——
test('json 序列化对应 application/json', () => {
  assert.equal(typeForFormat('json'), 'application/json');
});
test('text 序列化对应 text/plain', () => {
  assert.equal(typeForFormat('text'), 'text/plain');
});
test('直接传完整类型原样归一认可', () => {
  assert.equal(typeForFormat('APPLICATION/JSON'), 'application/json');
  assert.equal(typeForFormat('text/plain; charset=utf-8'), 'text/plain');
});
test('未知格式抛错而不是悄悄默认 JSON', () => {
  assert.throws(() => typeForFormat('xml'), /未知序列化格式/);
  assert.throws(() => typeForFormat(''), /缺少序列化格式/);
});
test('出口统一补 utf-8 字符集', () => {
  assert.equal(withCharset('application/json'), 'application/json; charset=utf-8');
  assert.equal(withCharset('text/plain'), 'text/plain; charset=utf-8');
});
test('老代码写的 gbk 字符集被出口覆盖成 utf-8', () => {
  assert.equal(withCharset('text/plain; charset=gbk'), 'text/plain; charset=utf-8');
});
test('字符集大小写归一', () => {
  assert.equal(withCharset('application/json; charset=UTF-8'), 'application/json; charset=utf-8');
});
test('比较类型忽略参数', () => {
  assert.equal(baseType('text/plain; charset=gbk'), 'text/plain');
  assert.equal(sameType('text/plain; charset=utf-8', 'text/plain; charset=gbk'), true);
  assert.equal(sameType('application/json', 'text/plain'), false);
});
test('JSON 类型判定', () => {
  assert.equal(isJsonContentType('application/json; charset=utf-8'), true);
  assert.equal(isJsonContentType('text/plain; charset=utf-8'), false);
});
