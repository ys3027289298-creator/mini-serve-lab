
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signHeaders, splitSigs, shouldSkip, coverage, tooLong } from '../src/sig.mjs';

test('只签指定字段', () => {
  const s = signHeaders({ host: 'a', 'x-other': 'b' }, { include: ['host'] });
  assert.equal(s, 'host: a');
});
test('字段名小写化', () => {
  assert.ok(signHeaders({ Host: 'a' }, { include: ['host'] }).startsWith('host:'));
});
test('缺字段被跳过', () => {
  assert.equal(signHeaders({}, { include: ['host'] }), '');
});
test('值两端空白被裁掉', () => {
  assert.equal(signHeaders({ host: '  a  ' }, { include: ['host'] }), 'host: a');
});
test('按给定顺序拼接', () => {
  const s = signHeaders({ a: '1', b: '2' }, { include: ['b', 'a'] });
  assert.ok(s.indexOf('b:') < s.indexOf('a:'));
});
test('拆分多个签名', () => {
  assert.deepEqual(splitSigs('a, b'), ['a', 'b']);
});
test('空签名头返回空', () => {
  assert.deepEqual(splitSigs(''), []);
});
test('默认跳过的头', () => {
  assert.equal(shouldSkip('connection'), true);
});
test('可签的头不跳', () => {
  assert.equal(shouldSkip('host'), false);
});
test('覆盖完整', () => {
  assert.equal(coverage(['host', 'date']).complete, true);
});
test('缺关键头被发现', () => {
  assert.deepEqual(coverage(['host']).missing, ['date']);
});
test('签名过长', () => {
  assert.equal(tooLong('x'.repeat(5000)), true);
});
test('长度正常', () => {
  assert.equal(tooLong('abc'), false);
});
