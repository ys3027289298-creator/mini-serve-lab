
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBatch, plan, assemble, limit } from '../src/batchrpc.mjs';

test('解析合法批量', () => {
  assert.equal(parseBatch([{ method: 'get', path: '/a' }]).ok, true);
});
test('非数组拒绝', () => {
  assert.equal(parseBatch({}).reason, 'not_array');
});
test('过多拒绝', () => {
  assert.equal(parseBatch(new Array(60).fill({ method: 'GET', path: '/' })).reason, 'too_many');
});
test('缺方法报错', () => {
  const r = parseBatch([{ path: '/a' }]);
  assert.equal(r.items[0].reason, 'bad_request');
});
test('方法大写化', () => {
  assert.equal(parseBatch([{ method: 'get', path: '/a' }]).items[0].method, 'GET');
});
test('保留业务 id', () => {
  assert.equal(parseBatch([{ method: 'GET', path: '/a', id: 'x' }]).items[0].id, 'x');
});
test('读请求可并发', () => {
  const p = plan([{ i: 0, ok: true, method: 'GET' }, { i: 1, ok: true, method: 'POST' }]);
  assert.deepEqual(p.parallel, [0]);
});
test('写请求串行', () => {
  const p = plan([{ i: 0, ok: true, method: 'GET' }, { i: 1, ok: true, method: 'POST' }]);
  assert.deepEqual(p.serial, [1]);
});
test('HEAD 算读', () => {
  const p = plan([{ i: 0, ok: true, method: 'HEAD' }]);
  assert.deepEqual(p.parallel, [0]);
});
test('部分失败用 207', () => {
  const r = assemble([{ ok: true, status: 200 }, { ok: false, reason: 'x' }]);
  assert.equal(r.status, 207);
});
test('全失败用 400', () => {
  const r = assemble([{ ok: false, reason: 'x' }]);
  assert.equal(r.status, 400);
});
test('逐项带出状态', () => {
  const r = assemble([{ ok: true, status: 201, body: 'x' }]);
  assert.equal(r.body[0].status, 201);
});
test('失败项带原因', () => {
  const r = assemble([{ ok: false, reason: 'nope' }]);
  assert.equal(r.body[0].error, 'nope');
});
test('超限截断', () => {
  const r = limit(new Array(60).fill(1), { maxItems: 50 });
  assert.equal(r.truncated, true);
  assert.equal(r.dropped, 10);
});
test('未超限不截断', () => {
  assert.equal(limit([1]).truncated, false);
});
