
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  satisfies,
  topological,
  NAMES,
  PRESET_CONSTRAINTS,
  resolveOrder,
} from '../src/order.mjs';

test('偏序解出唯一合法顺序：日志最外，解析->鉴权->业务', () => {
  const r = topological(NAMES, PRESET_CONSTRAINTS);
  assert.equal(r.cycle, null);
  assert.equal(r.unique, true);
  assert.deepEqual(r.order, ['logger', 'bodyParser', 'auth', 'business']);
});

test('resolveOrder 的结果满足全部约束', () => {
  assert.equal(satisfies(resolveOrder(), PRESET_CONSTRAINTS), true);
});

test('错误顺序（鉴权先于解析）违反约束', () => {
  const bad = ['logger', 'auth', 'bodyParser', 'business'];
  assert.equal(satisfies(bad, PRESET_CONSTRAINTS), false);
});

test('有环 => 依赖设计错误，消费方按环信息抛异常', () => {
  const cyclic = [
    ...PRESET_CONSTRAINTS,
    ['auth', 'bodyParser'], // 与 bodyParser -> auth 成环
  ];
  const r = topological(NAMES, cyclic);
  assert.deepEqual(r.cycle.sort(), ['auth', 'bodyParser']);
  assert.throws(() => {
    if (r.cycle) throw new Error(`依赖存在环: ${r.cycle.join(' -> ')}`);
  }, /环/);
});

test('约束不足 => 解不唯一（顺序有歧义）', () => {
  const r = topological(['a', 'b', 'c'], [['a', 'c']]);
  assert.equal(r.unique, false);
  assert.equal(r.cycle, null);
});

test('约束引用未知节点直接报错', () => {
  assert.throws(() => topological(['a'], [['a', 'x']]), /未知节点/);
});
