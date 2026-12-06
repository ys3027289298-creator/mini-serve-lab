
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, merge, matches, missing } from '../src/vary.mjs';

test('解析逗号分隔', () => {
  assert.deepEqual(parse('Accept, User-Agent'), ['accept', 'user-agent']);
});
test('星号单独返回', () => {
  assert.deepEqual(parse('*'), ['*']);
});
test('空头返回空', () => {
  assert.deepEqual(parse(''), []);
});
test('合并去重', () => {
  assert.equal(merge('accept', 'accept, user-agent'), 'accept, user-agent');
});
test('合并后排序', () => {
  assert.equal(merge('user-agent', 'accept'), 'accept, user-agent');
});
test('任一方星号则整体星号', () => {
  assert.equal(merge('*', 'accept'), '*');
});
test('维度相同可共用', () => {
  assert.equal(matches('accept', { accept: 'json' }, { accept: 'json' }), true);
});
test('维度不同不能共用', () => {
  assert.equal(matches('accept', { accept: 'json' }, { accept: 'xml' }), false);
});
test('未声明的维度不影响', () => {
  assert.equal(matches('accept', { accept: 'json', 'user-agent': 'a' }, { accept: 'json', 'user-agent': 'b' }), true);
});
test('星号永不匹配', () => {
  assert.equal(matches('*', {}, {}), false);
});
test('缺失的维度被指出', () => {
  assert.deepEqual(missing('accept', ['accept', 'user-agent']), ['user-agent']);
});
test('星号不报缺失', () => {
  assert.deepEqual(missing('*', ['accept']), []);
});
