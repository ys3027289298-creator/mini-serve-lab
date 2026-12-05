
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuery } from '../src/orm.mjs';

test('基础查询', () => {
  assert.deepEqual(createQuery('users').toSQL(), { sql: 'SELECT * FROM users', params: [] });
});
test('单条件参数化', () => {
  const q = createQuery('users').where('id', '=', 1).toSQL();
  assert.equal(q.sql, 'SELECT * FROM users WHERE id = ?');
  assert.deepEqual(q.params, [1]);
});
test('多条件用 AND', () => {
  const q = createQuery('u').where('a', '=', 1).where('b', '>', 2).toSQL();
  assert.ok(q.sql.includes('a = ? AND b > ?'));
});
test('in 展开占位符', () => {
  const q = createQuery('u').where('id', 'in', [1, 2, 3]).toSQL();
  assert.ok(q.sql.includes('IN (?,?,?)'));
  assert.deepEqual(q.params, [1, 2, 3]);
});
test('排序方向', () => {
  assert.ok(createQuery('u').orderBy('id', 'desc').toSQL().sql.includes('DESC'));
});
test('分页换算', () => {
  const q = createQuery('u').page(3, 10).toSQL();
  assert.ok(q.sql.includes('LIMIT 10 OFFSET 20'));
});
test('非法运算符抛错', () => {
  assert.throws(() => createQuery('u').where('a', '; DROP', 1), /bad op/);
});
test('列名注入被拒', () => {
  assert.throws(() => createQuery('u').where('a; DROP TABLE u', '=', 1), /bad column/);
});
test('非法页码抛错', () => {
  assert.throws(() => createQuery('u').page(0, 10), /bad page/);
});
test('参数与 SQL 分离', () => {
  const q = createQuery('u').where('name', '=', "x' OR '1'='1").toSQL();
  assert.ok(!q.sql.includes("OR '1'"));
  assert.equal(q.params[0], "x' OR '1'='1");
});
