
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shallow, deep, createCounter, readiness } from '../src/liveness.mjs';

test('浅检查总是通过', () => {
  assert.equal(shallow().ok, true);
});
test('依赖都正常', () => {
  assert.equal(deep({ db: true }).ok, true);
});
test('关键依赖挂了判定失败', () => {
  assert.equal(deep({ db: false }, { critical: ['db'] }).reason, 'critical_down');
});
test('非关键依赖挂了算降级', () => {
  const r = deep({ cache: false }, { critical: ['db'] });
  assert.equal(r.degraded, true);
});
test('降级不影响存活', () => {
  assert.equal(deep({ cache: false }, { critical: ['db'] }).ok, true);
});
test('单次失败不摘除', () => {
  const c = createCounter();
  assert.equal(c.record('a', false).down, false);
});
test('连续失败达到阈值摘除', () => {
  const c = createCounter({ threshold: 2 });
  c.record('a', false);
  assert.equal(c.record('a', false).down, true);
});
test('成功清零', () => {
  const c = createCounter();
  c.record('a', false);
  c.record('a', true);
  assert.equal(c.get('a'), 0);
});
test('就绪时返回两百', () => {
  assert.equal(readiness(true).status, 200);
});
test('未就绪返回五百零三', () => {
  assert.equal(readiness(false).status, 503);
});
