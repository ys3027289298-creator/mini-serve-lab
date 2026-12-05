
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, rules } from '../src/validate.mjs';

const schema = {
  name: [rules.required, rules.len(3)],
  age: [rules.int, rules.min(0), rules.max(150)],
};

test('全部合法', () => {
  const r = validate(schema, { name: 'abc', age: 20 });
  assert.equal(r.ok, true);
  assert.equal(r.value.name, 'abc');
});
test('必填缺失', () => {
  const r = validate(schema, { age: 20 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.name.includes('必填'));
});
test('长度不符', () => {
  const r = validate(schema, { name: 'ab', age: 1 });
  assert.equal(r.ok, false);
});
test('类型不符', () => {
  const r = validate(schema, { name: 'abc', age: 1.5 });
  assert.equal(r.ok, false);
});
test('低于下限', () => {
  const r = validate(schema, { name: 'abc', age: -1 });
  assert.equal(r.ok, false);
});
test('高于上限', () => {
  const r = validate(schema, { name: 'abc', age: 200 });
  assert.equal(r.ok, false);
});
test('多个错误同时收集', () => {
  const r = validate(schema, {});
  assert.ok(r.errors.name && r.errors.age);
});
test('strict 拦未知字段', () => {
  const r = validate(schema, { name: 'abc', age: 1, x: 9 }, { strict: true });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.__unknown, ['x']);
});
test('非 strict 放行未知字段', () => {
  const r = validate(schema, { name: 'abc', age: 1, x: 9 });
  assert.equal(r.ok, true);
});
test('空输入全部报错', () => {
  assert.equal(validate(schema, null).ok, false);
});
