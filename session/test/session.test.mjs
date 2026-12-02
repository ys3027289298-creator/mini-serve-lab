
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessions } from '../src/session.mjs';

function clock() { let t = 1000; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('创建返回 id', () => {
  const s = createSessions();
  assert.ok(s.create('u1'));
});
test('有效期内可取到用户', () => {
  const s = createSessions();
  assert.equal(s.touch(s.create('u1')).userId, 'u1');
});
test('过期后取不到', () => {
  const c = clock();
  const s = createSessions({ ttlMs: 100, now: c.now });
  const id = s.create('u1');
  c.tick(200);
  assert.equal(s.touch(id), null);
});
test('touch 续期', () => {
  const c = clock();
  const s = createSessions({ ttlMs: 100, now: c.now });
  const id = s.create('u1');
  c.tick(80);
  s.touch(id);
  c.tick(80);
  assert.ok(s.touch(id));
});
test('销毁后无效', () => {
  const s = createSessions();
  const id = s.create('u1');
  s.destroy(id);
  assert.equal(s.touch(id), null);
});
test('超过上限踢最旧的', () => {
  const c = clock();
  const s = createSessions({ maxPerUser: 2, now: c.now });
  s.create('u1');
  c.tick(10);
  s.create('u1');
  c.tick(10);
  s.create('u1');
  assert.equal(s.count('u1'), 2);
});
test('踢出全部会话', () => {
  const s = createSessions({ maxPerUser: 5 });
  s.create('u1'); s.create('u1');
  assert.equal(s.destroyAll('u1'), 2);
  assert.equal(s.count('u1'), 0);
});
test('不同用户互不影响', () => {
  const s = createSessions();
  s.create('u1');
  s.create('u2');
  s.destroyAll('u1');
  assert.equal(s.count('u2'), 1);
});
test('每次创建 id 不同', () => {
  const s = createSessions();
  assert.notEqual(s.create('u1'), s.create('u1'));
});
