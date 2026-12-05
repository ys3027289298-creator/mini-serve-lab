
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTracer } from '../src/tracing.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('span 记录耗时', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const s = tr.start('db');
  c.tick(50);
  assert.equal(tr.end(s), 50);
});
test('嵌套 span 挂在父上', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const child = tr.start('db');
  assert.equal(child.parent, p);
  assert.equal(p.children.length, 1);
});
test('只有根进入 roots', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  tr.start('a'); tr.start('b'); tr.end({ start: 0, end: 0, dur: 0, children: [] });
  assert.equal(tr.roots().length, 1);
});
test('自身耗时扣除子 span', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const ch = tr.start('db');
  c.tick(30); tr.end(ch);
  c.tick(20); tr.end(p);
  assert.equal(p.dur, 50);
  assert.equal(tr.selfTime(p), 20);
});
test('深度计算', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const a = tr.start('a');
  const b = tr.start('b');
  const cc = tr.start('c');
  assert.equal(tr.depth(cc), 2);
  tr.end(cc); tr.end(b); tr.end(a);
});
test('慢调用按耗时降序', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const a = tr.start('fast'); c.tick(5); tr.end(a);
  const b = tr.start('slow'); c.tick(100); tr.end(b);
  const r = tr.slow(10);
  assert.equal(r[0].name, 'slow');
  assert.equal(r.length, 1);
});
test('采样率为 0 时全部不采样', () => {
  const tr = createTracer({ sampleRate: 0, rand: () => 0.5 });
  assert.equal(tr.start('x').sampled, false);
});
test('采样率 1 时全部采样', () => {
  const tr = createTracer({ sampleRate: 1, rand: () => 0 });
  assert.equal(tr.start('x').sampled, true);
});
test('未结束的 span 不算慢调用', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  tr.start('x');
  assert.equal(tr.slow(0).length, 0);
});
