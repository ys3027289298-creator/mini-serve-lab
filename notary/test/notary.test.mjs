
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest, append, verify, stamp } from '../src/notary.mjs';

test('摘要长度固定', () => {
  assert.equal(digest({ a: 1 }).length, 8);
});
test('相同内容摘要相同', () => {
  assert.equal(digest({ a: 1 }), digest({ a: 1 }));
});
test('内容不同摘要不同', () => {
  assert.notEqual(digest({ a: 1 }), digest({ a: 2 }));
});
test('第一条的前置为空串', () => {
  assert.equal(append([], { x: 1 }, 0).chain[0].prev, '0'.repeat(8));
});
test('第二条指向前一条', () => {
  const r = append([], { x: 1 }, 0);
  const r2 = append(r.chain, { x: 2 }, 1);
  assert.equal(r2.chain[1].prev, r.hash);
});
test('完整链校验通过', () => {
  let c = [];
  for (let i = 0; i < 3; i++) c = append(c, { i }, i).chain;
  assert.equal(verify(c).ok, true);
});
test('篡改内容被查出', () => {
  let c = [];
  for (let i = 0; i < 3; i++) c = append(c, { i }, i).chain;
  c[1] = { ...c[1], payload: { i: 99 } };
  const r = verify(c);
  assert.equal(r.ok, false);
  assert.equal(r.at, 2);
});
test('篡改前置被查出', () => {
  let c = [];
  for (let i = 0; i < 2; i++) c = append(c, { i }, i).chain;
  c[1] = { ...c[1], prev: 'deadbeef' };
  assert.equal(verify(c).reason, 'prev_mismatch');
});
test('时间戳原样返回', () => {
  assert.equal(stamp(1000).at, 1000);
});
