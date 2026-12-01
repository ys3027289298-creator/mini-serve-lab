
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenBucket, slidingWindow } from '../src/ratelimit.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('桶满时可取', () => {
  const b = tokenBucket({ capacity: 3, refillPerSec: 1 });
  assert.equal(b.take().ok, true);
});
test('取空后拒绝', () => {
  const b = tokenBucket({ capacity: 2, refillPerSec: 1 });
  b.take(); b.take();
  assert.equal(b.take().ok, false);
});
test('拒绝时给等待时间', () => {
  const b = tokenBucket({ capacity: 1, refillPerSec: 1 });
  b.take();
  const r = b.take();
  assert.equal(r.ok, false);
  assert.ok(r.retryAfterMs >= 900);
});
test('随时间回填', () => {
  const c = clock();
  const b = tokenBucket({ capacity: 5, refillPerSec: 1, now: c.now });
  b.take(5);
  c.tick(3000);
  assert.equal(b.take(2).ok, true);
});
test('回填不超容量', () => {
  const c = clock();
  const b = tokenBucket({ capacity: 2, refillPerSec: 100, now: c.now });
  c.tick(10_000);
  assert.equal(b.peek(), 2);
});

test('窗口内超限拒绝', () => {
  const w = slidingWindow({ limit: 2, windowMs: 1000 });
  assert.equal(w.take().ok, true);
  assert.equal(w.take().ok, true);
  assert.equal(w.take().ok, false);
});
test('窗口滑过后放行', () => {
  const c = clock();
  const w = slidingWindow({ limit: 2, windowMs: 1000, now: c.now });
  w.take(); w.take();
  c.tick(1000);
  assert.equal(w.take().ok, true);
});
test('窗口拒绝给等待', () => {
  const c = clock();
  const w = slidingWindow({ limit: 1, windowMs: 1000, now: c.now });
  w.take();
  c.tick(400);
  const r = w.take();
  assert.equal(r.ok, false);
  assert.equal(r.retryAfterMs, 600);
});
test('计数随窗口衰减', () => {
  const c = clock();
  const w = slidingWindow({ limit: 5, windowMs: 1000, now: c.now });
  w.take(); w.take();
  c.tick(1001);
  w.take();
  assert.equal(w.count(), 1);
});
