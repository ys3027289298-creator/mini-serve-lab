
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hints, dedupe, schedule, shouldStop } from '../src/preload.mjs';

test('相对地址补前缀', () => {
  assert.equal(hints([{ href: '/a.js' }], { base: 'https://a.com' })[0].href, 'https://a.com/a.js');
});
test('绝对地址不变', () => {
  assert.equal(hints([{ href: 'https://b.com/a.js' }])[0].href, 'https://b.com/a.js');
});
test('默认优先级自动', () => {
  assert.equal(hints([{ href: '/a' }])[0].priority, 'auto');
});
test('按类型去重', () => {
  const r = dedupe([{ href: '/a', as: 'script' }, { href: '/a', as: 'script' }]);
  assert.equal(r.length, 1);
});
test('不同类型不算重复', () => {
  const r = dedupe([{ href: '/a', as: 'script' }, { href: '/a', as: 'style' }]);
  assert.equal(r.length, 2);
});
test('高优先级数量受限', () => {
  const r = schedule([{ priority: 'high' }, { priority: 'high' }, { priority: 'high' }, { priority: 'high' }], { highMax: 2 });
  assert.equal(r.high.length, 2);
});
test('被降级的数量', () => {
  const r = schedule([{ priority: 'high' }, { priority: 'high' }], { highMax: 1 });
  assert.equal(r.downgraded, 1);
});
test('低优先级不受限', () => {
  const r = schedule([{ priority: 'low' }, { priority: 'low' }], { highMax: 0 });
  assert.equal(r.low.length, 2);
});
test('计量网络停止预加载', () => {
  assert.equal(shouldStop({ metered: true }).reason, 'metered');
});
test('页面隐藏停止', () => {
  assert.equal(shouldStop({ hidden: true }).reason, 'hidden');
});
test('正常继续', () => {
  assert.equal(shouldStop({}).stop, false);
});
