
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sign, createReceiver, createSender } from '../src/webhook.mjs';

function clock() { let t = 1000000; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('签名确定', () => {
  assert.equal(sign({ a: 1 }, 'k'), sign({ a: 1 }, 'k'));
});
test('无密钥返回 null', () => {
  assert.equal(sign({}, null), null);
});
test('签名随内容变', () => {
  assert.notEqual(sign({ a: 1 }, 'k'), sign({ a: 2 }, 'k'));
});

test('正确签名通过', () => {
  const c = clock();
  const payload = { x: 1 };
  const r = createReceiver({ secret: 'k', now: c.now });
  assert.equal(r.accept({ payload, signature: sign(payload, 'k'), timestamp: c.now(), id: 'a' }).ok, true);
});
test('签名错被拒', () => {
  const c = clock();
  const r = createReceiver({ secret: 'k', now: c.now });
  assert.equal(r.accept({ payload: {}, signature: 'bad', timestamp: c.now() }).reason, 'bad_signature');
});
test('过期被拒', () => {
  const c = clock();
  const payload = {};
  const r = createReceiver({ secret: 'k', now: c.now, windowMs: 100 });
  c.tick(200);
  const res = r.accept({ payload, signature: sign(payload, 'k'), timestamp: c.now() - 200 });
  assert.equal(res.reason, 'expired');
});
test('重放被拒', () => {
  const c = clock();
  const payload = {};
  const r = createReceiver({ secret: 'k', now: c.now });
  const args = { payload, signature: sign(payload, 'k'), timestamp: c.now(), id: 'same' };
  r.accept(args);
  assert.equal(r.accept(args).reason, 'replayed');
});
test('无 id 不去重', () => {
  const c = clock();
  const payload = {};
  const r = createReceiver({ secret: 'k', now: c.now });
  const args = { payload, signature: sign(payload, 'k'), timestamp: c.now() };
  r.accept(args);
  assert.equal(r.accept(args).ok, true);
});

test('退避递增', () => {
  const s = createSender({ baseMs: 100 });
  assert.equal(s.plan(0).delay, 100);
  assert.equal(s.plan(1).delay, 200);
  assert.equal(s.plan(2).delay, 400);
});
test('超过次数返回 null', () => {
  assert.equal(createSender({ maxAttempt: 2 }).plan(2), null);
});
test('最后一次有标记', () => {
  assert.equal(createSender({ maxAttempt: 3 }).plan(2).final, true);
});
test('失败后重试成功', async () => {
  let n = 0;
  const r = await createSender().send(async () => { if (n++ < 1) throw new Error('x'); return 'ok'; });
  assert.equal(r.value, 'ok');
  assert.equal(r.attempts, 2);
});
test('用尽返回失败', async () => {
  const r = await createSender({ maxAttempt: 2 }).send(async () => { throw new Error('bad'); });
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
});
