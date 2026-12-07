
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, start, end, duration, sampled, checkParent } from '../src/span.mjs';

test('未结束的片段没有耗时', () => {
  assert.equal(duration(create('a', null, 'x')).open, true);
});
test('结束后能算耗时', () => {
  const s = create('a', null, 'x');
  start(s, 100); end(s, 250);
  assert.equal(duration(s).ms, 150);
});
test('开始时间被记录', () => {
  const s = create('a', null, 'x');
  start(s, 42);
  assert.equal(s.startedAt, 42);
});
test('全采样返回真', () => {
  assert.equal(sampled('t', 1), true);
});
test('零采样返回假', () => {
  assert.equal(sampled('t', 0), false);
});
test('采样结果对同一追踪稳定', () => {
  assert.equal(sampled('abc', 0.5), sampled('abc', 0.5));
});
test('子片段之和小于父片段', () => {
  const p = create('p', null, 'parent');
  start(p, 0); end(p, 100);
  const c = create('c', 'p', 'child');
  start(c, 10); end(c, 50);
  assert.equal(checkParent(p, [c]).ok, true);
});
test('超出父片段被指出', () => {
  const p = create('p', null, 'parent');
  start(p, 0); end(p, 50);
  const c = create('c', 'p', 'child');
  start(c, 0); end(c, 100);
  assert.equal(checkParent(p, [c]).ok, false);
});
test('父片段未结束不判定', () => {
  assert.equal(checkParent(create('p', null, 'x'), []).reason, 'open');
});
