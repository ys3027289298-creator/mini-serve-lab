
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFlags } from '../src/feature.mjs';

const defs = {
  a: { default: false },
  b: { default: true },
  g: { percent: 50 },
};
test('默认关闭', () => {
  assert.equal(createFlags({ defs }).isOn('a'), false);
});
test('默认开启', () => {
  assert.equal(createFlags({ defs }).isOn('b'), true);
});
test('未知开关为关', () => {
  assert.equal(createFlags({ defs }).isOn('nope'), false);
});
test('覆盖优先于灰度', () => {
  const f = createFlags({ defs });
  f.setOverride('g', true);
  assert.equal(f.isOn('g', 'u1'), true);
});
test('覆盖为关也生效', () => {
  const f = createFlags({ defs });
  f.setOverride('b', false);
  assert.equal(f.isOn('b'), false);
});
test('清除覆盖回到默认', () => {
  const f = createFlags({ defs });
  f.setOverride('a', true);
  f.clearOverride('a');
  assert.equal(f.isOn('a'), false);
});
test('灰度分桶稳定', () => {
  const f = createFlags({ defs });
  const a = f.isOn('g', 'user42');
  assert.equal(f.isOn('g', 'user42'), a);
});
test('灰度 0 全关', () => {
  const f = createFlags({ defs: { z: { percent: 0 } } });
  for (let i = 0; i < 20; i++) assert.equal(f.isOn('z', 'u' + i), false);
});
test('灰度 100 全开', () => {
  const f = createFlags({ defs: { z: { percent: 100 } } });
  for (let i = 0; i < 20; i++) assert.equal(f.isOn('z', 'u' + i), true);
});
test('改覆盖后缓存失效', () => {
  const f = createFlags({ defs });
  const before = f.isOn('a');
  f.setOverride('a', true);
  assert.notEqual(f.isOn('a'), before);
});
test('invalidate 更新时间戳', () => {
  let t = 0;
  const f = createFlags({ defs, now: () => t });
  const s1 = f.stamp;
  t = 100;
  f.invalidate();
  assert.ok(f.stamp > s1);
});
