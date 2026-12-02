
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, fingerprint } from '../src/idempotency.mjs';

function withClock() {
  let t = 1000;
  const now = () => t;
  const advance = (ms) => { t += ms; };
  return { now, advance };
}

test('首次不命中', () => {
  const s = createStore();
  assert.equal(s.begin('k').hit, false);
});
test('完成后命中返回结果', () => {
  const s = createStore();
  s.begin('k'); s.commit('k', { id: 7 });
  assert.deepEqual(s.begin('k').result, { id: 7 });
});
test('处理中命中标记 running', () => {
  const s = createStore();
  s.begin('k');
  assert.equal(s.begin('k').running, true);
});
test('失败后可重试', () => {
  const s = createStore();
  s.begin('k'); s.fail('k');
  assert.equal(s.begin('k').hit, false);
});
test('过期后可重用', () => {
  const { now, advance } = withClock();
  const s = createStore({ ttlMs: 100, now });
  s.begin('k'); s.commit('k', 1);
  assert.equal(s.begin('k').hit, true);
  advance(200);
  assert.equal(s.begin('k').hit, false);
});
test('不同键互不影响', () => {
  const s = createStore();
  s.begin('a'); s.begin('b');
  assert.equal(s.size(), 2);
});
test('指纹稳定', () => {
  assert.equal(fingerprint('POST', '/o', { a: 1 }), fingerprint('POST', '/o', { a: 1 }));
});
test('指纹随方法变', () => {
  assert.notEqual(fingerprint('POST', '/o', {}), fingerprint('PUT', '/o', {}));
});
test('指纹随体变', () => {
  assert.notEqual(fingerprint('POST', '/o', { a: 1 }), fingerprint('POST', '/o', { a: 2 }));
});
test('体为空与 null 等价', () => {
  assert.equal(fingerprint('GET', '/x', undefined), fingerprint('GET', '/x', null));
});
