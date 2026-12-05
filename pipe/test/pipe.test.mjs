
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSplitter, createFixedSplitter, idleTimeout, propagateError } from '../src/pipe.mjs';

test('按分隔符拆分', () => {
  const s = createSplitter('\n');
  assert.deepEqual(s.push('a\nb\n'), ['a', 'b']);
});
test('粘包等下一块', () => {
  const s = createSplitter('\n');
  assert.deepEqual(s.push('abc'), []);
  assert.deepEqual(s.push('d\n'), ['abcd']);
});
test('剩余数据在 flush 时吐出', () => {
  const s = createSplitter('\n');
  s.push('tail');
  assert.deepEqual(s.flush(), ['tail']);
});
test('空剩余 flush 返回空', () => {
  const s = createSplitter('\n');
  assert.deepEqual(s.flush(), []);
});
test('多分隔符连续出现', () => {
  const s = createSplitter(',');
  assert.deepEqual(s.push('a,,b'), ['a', '']);
});
test('固定长度切块', () => {
  const s = createFixedSplitter(4);
  assert.equal(s.push(Buffer.from('12345678')).length, 2);
});
test('不足一块时等待', () => {
  const s = createFixedSplitter(4);
  assert.equal(s.push(Buffer.from('12')).length, 0);
  assert.equal(s.pending, 2);
});
test('累积到一块再切', () => {
  const s = createFixedSplitter(4);
  s.push(Buffer.from('12'));
  assert.equal(s.push(Buffer.from('34')).length, 1);
});
test('固定长度 flush 吐剩余', () => {
  const s = createFixedSplitter(4);
  s.push(Buffer.from('1'));
  assert.equal(s.flush()[0].length, 1);
});
test('空闲未超时', () => {
  assert.equal(idleTimeout(0, 1000, { idleMs: 5000 }).timeout, false);
});
test('空闲超时', () => {
  assert.equal(idleTimeout(0, 6000, { idleMs: 5000 }).timeout, true);
});
test('错误传播到后继', () => {
  const r = propagateError(['a', 'b', 'c'], 'b');
  assert.deepEqual(r.aborted, ['c']);
});
test('无错误不阻断', () => {
  assert.deepEqual(propagateError(['a'], 'x').aborted, []);
});
