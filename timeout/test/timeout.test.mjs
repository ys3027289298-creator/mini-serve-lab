
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetChain, remaining, attribute, maxAttempts } from '../src/timeout.mjs';

test('预算逐级递减', () => {
  const b = budgetChain(300, ['gateway', 'service', 'db']);
  assert.equal(b[0].ms, 100);
  assert.equal(b[1].ms, 100);
});
test('总和不超预算', () => {
  const b = budgetChain(300, ['a', 'b', 'c']);
  assert.ok(b.reduce((x, y) => x + y.ms, 0) <= 300);
});
test('非法参数返回 null', () => {
  assert.equal(budgetChain(0, ['a']), null);
});
test('空阶段返回 null', () => {
  assert.equal(budgetChain(100, []), null);
});

test('剩余时间', () => {
  assert.equal(remaining(100, 30), 70);
});
test('用完为 0', () => {
  assert.equal(remaining(100, 150), 0);
});

test('未超时不归因', () => {
  assert.equal(attribute({ localMs: 10, downstreamMs: 20, budgetMs: 100 }).exceeded, false);
});
test('下游为主', () => {
  assert.equal(attribute({ localMs: 10, downstreamMs: 200, budgetMs: 100 }).dominant, 'downstream');
});
test('本地为主', () => {
  assert.equal(attribute({ localMs: 200, downstreamMs: 10, budgetMs: 100 }).dominant, 'local');
});
test('给出超出量', () => {
  assert.equal(attribute({ localMs: 100, downstreamMs: 100, budgetMs: 100 }).over, 100);
});

test('重试次数', () => {
  assert.equal(maxAttempts(300, 100), 3);
});
test('至少一次', () => {
  assert.equal(maxAttempts(50, 100), 1);
});
test('非法参数为 0', () => {
  assert.equal(maxAttempts(0, 100), 0);
});
