
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, match, score } from '../src/router.mjs';

test('静态路径命中', () => {
  assert.deepEqual(match(compile('/users/list'), '/users/list').params, {});
});
test('静态路径不命中', () => {
  assert.equal(match(compile('/users/list'), '/users/find'), null);
});
test('参数段解析', () => {
  const r = match(compile('/users/:id'), '/users/42');
  assert.equal(r.params.id, '42');
});
test('参数段解码', () => {
  const r = match(compile('/u/:name'), '/u/a%20b');
  assert.equal(r.params.name, 'a b');
});
test('多参数', () => {
  const r = match(compile('/a/:x/b/:y'), '/a/1/b/2');
  assert.deepEqual(r.params, { x: '1', y: '2' });
});
test('段数不足不命中', () => {
  assert.equal(match(compile('/a/b/c'), '/a/b'), null);
});
test('段数过多不命中', () => {
  assert.equal(match(compile('/a/b'), '/a/b/c'), null);
});
test('通配吞掉剩余段', () => {
  const r = match(compile('/files/*'), '/files/a/b/c');
  assert.deepEqual(r.rest, ['a', 'b', 'c']);
});
test('优先级：静态高于参数', () => {
  assert.ok(score(compile('/users/list')) > score(compile('/users/:id')));
});
test('优先级：参数高于通配', () => {
  assert.ok(score(compile('/a/:id')) > score(compile('/a/*')));
});
