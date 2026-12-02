
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionService } from '../src/service.mjs';
import { createSessions } from '../src/session.mjs';
import { createBuggyRotationService } from '../src/legacy-rotation.mjs';
import { createVirtualClock, runTrace, firstDivergence } from '../src/replay.mjs';

function clock() { let t = 1000; return { now: () => t, tick: (ms) => { t += ms; }, set: (ms) => { t = ms; }, value: () => t }; }

const HW_A = { model: 'PhoneX', osVersion: '17.2' };
const HW_B = { model: 'PhoneX', osVersion: '17.2' }; // 同型号同版本：旧指纹会撞

test('两台同型号手机各自登录，maxPerUser=2 时共存且互不踢', () => {
  const c = clock();
  const svc = createSessionService({ ttlMs: 10_000, maxPerUser: 2, now: c.now });
  const A = svc.login('u1', { hardware: HW_A, installId: 'inst-A' });
  c.tick(10);
  const B = svc.login('u1', { hardware: HW_B, installId: 'inst-B' });
  assert.notEqual(A.sessionId, B.sessionId);
  assert.notEqual(A.deviceFingerprint, B.deviceFingerprint); // 安装标识把同型号分开
  assert.equal(svc.count('u1'), 2);

  // 交替刷页面若干拍：两台都一直有效
  for (let i = 0; i < 20; i++) {
    c.tick(5);
    const ra = svc.request(A.sessionId, { ip: '10.0.0.1', dc: 'dc-a' });
    const rb = svc.request(B.sessionId, { ip: '10.0.0.2', dc: 'dc-b' });
    assert.equal(ra.authenticated, true, `A 第 ${i} 拍被误踢: ${JSON.stringify(ra)}`);
    assert.equal(rb.authenticated, true, `B 第 ${i} 拍被误踢: ${JSON.stringify(rb)}`);
  }
  assert.equal(svc.count('u1'), 2);
});

test('请求只续期不换 id：登录拿到的 id 与 50 次请求后完全相同', () => {
  const c = clock();
  const svc = createSessionService({ ttlMs: 100, now: c.now });
  const { sessionId } = svc.login('u1', { hardware: HW_A, installId: 'a' });
  for (let i = 0; i < 50; i++) {
    c.tick(10); // 每次推进 10ms，TTL 100ms：靠续期续命
    const r = svc.request(sessionId);
    assert.equal(r.authenticated, true);
    assert.equal(r.sessionId, sessionId); // 身份恒定
  }
  c.tick(200); // 不再请求，超过 TTL
  assert.equal(svc.request(sessionId).authenticated, false);
});

test('过期与主动登出都会使 id 失效', () => {
  const c = clock();
  const svc = createSessionService({ ttlMs: 100, now: c.now });
  const id = svc.login('u1', { hardware: HW_A, installId: 'a' }).sessionId;
  assert.ok(svc.logout(id));
  assert.equal(svc.request(id).authenticated, false);

  const id2 = svc.login('u1', { hardware: HW_A, installId: 'a2' }).sessionId;
  c.tick(200);
  assert.equal(svc.request(id2).reason, 'session-invalid'); // peek 过期 -> request 判 invalid
});

test('logoutAll 踢出用户全部会话（改密码场景）', () => {
  const svc = createSessionService({ maxPerUser: 5 });
  const a = svc.login('u1', { hardware: HW_A, installId: 'a' }).sessionId;
  const b = svc.login('u1', { hardware: HW_B, installId: 'b' }).sessionId;
  const other = svc.login('u2', { hardware: HW_A, installId: 'c' }).sessionId;
  assert.equal(svc.logoutAll('u1'), 2);
  assert.equal(svc.request(a).authenticated, false);
  assert.equal(svc.request(b).authenticated, false);
  assert.equal(svc.request(other).authenticated, true);
});

test('第三个会话登录按最旧续期时间淘汰，上限仍为 2', () => {
  const c = clock();
  const svc = createSessionService({ ttlMs: 10_000, maxPerUser: 2, now: c.now });
  const A = svc.login('u1', { hardware: HW_A, installId: 'a' });
  c.tick(10);
  const B = svc.login('u1', { hardware: HW_B, installId: 'b' });
  c.tick(10);
  // A 最近被续期过吗？没有——A 的 expireAt 最早，第三个登录淘汰 A
  const C = svc.login('u1', { hardware: HW_A, installId: 'c' });
  assert.equal(svc.count('u1'), 2);
  assert.equal(svc.request(A.sessionId).authenticated, false);
  assert.equal(svc.request(B.sessionId).authenticated, true);
  assert.equal(svc.request(C.sessionId).authenticated, true);
});

test('默认不绑定 IP：WiFi 切移动网络后会话不断（题目反例）', () => {
  const svc = createSessionService({ ttlMs: 60_000 });
  const id = svc.login('u1', { hardware: HW_A, installId: 'a', ip: '192.168.1.10' }).sessionId;
  const r = svc.request(id, { ip: '172.20.3.9' }); // 切到移动网络，公网 IP 变了
  assert.equal(r.authenticated, true);
});

test('显式开启 IP 绑定时，IP 变化即拒（用于对照证明该策略的代价）', () => {
  const svc = createSessionService({ ttlMs: 60_000, bindIp: true });
  const id = svc.login('u1', { hardware: HW_A, installId: 'a', ip: '192.168.1.10' }).sessionId;
  const r = svc.request(id, { ip: '172.20.3.9' });
  assert.equal(r.authenticated, false);
  assert.equal(r.reason, 'ip-changed');
});

// ---- 重放确定性：题目明文验收 ----

function canonicalTrace() {
  // 两台同型号设备 A/B，用户 u1，最多 2 会话；交替刷页面，中间有时钟推进。
  return [
    { at: 0, op: 'login', as: 'A', userId: 'u1', hardware: HW_A, installId: 'inst-A', ip: '10.0.0.1', dc: 'dc-a' },
    { at: 10, op: 'login', as: 'B', userId: 'u1', hardware: HW_B, installId: 'inst-B', ip: '10.0.0.2', dc: 'dc-b' },
    { at: 20, op: 'call', ref: 'A', path: '/home', dc: 'dc-a' },
    { at: 30, op: 'call', ref: 'B', path: '/orders', dc: 'dc-b' },
    { at: 40, op: 'call', ref: 'A', path: '/settings', dc: 'dc-a' },
    { at: 50, op: 'call', ref: 'B', path: '/cart', dc: 'dc-b' },
    { at: 60, op: 'call', ref: 'A', path: '/home', dc: 'dc-a' },
    { at: 70, op: 'call', ref: 'B', path: '/orders', dc: 'dc-b' },
  ];
}

test('同一串请求重放两次：登录状态向量逐拍完全相同', () => {
  const trace = canonicalTrace();
  const build = () => createSessionService({ ttlMs: 60_000, maxPerUser: 2, now: createVirtualClock(0).now });
  const run1 = runTrace(build(), trace, createVirtualClock(0));
  const run2 = runTrace(build(), trace, createVirtualClock(0));
  const div = firstDivergence(run1, run2);
  assert.equal(div, null, `重放不一致: ${JSON.stringify(div)}`);
  // 两次回放里 A/B 的 sessionId 也各自相同
  assert.equal(run1.finalIds.A, run2.finalIds.A);
  assert.equal(run1.finalIds.B, run2.finalIds.B);
  // 所有 call 拍都是 authenticated，且 sessionId 就是登录时拿到的稳定 id
  for (const st of run1.states.filter((s) => s.op === 'call')) {
    assert.equal(st.state.authenticated, true);
    assert.equal(st.state.sessionId, run1.finalIds[st.ref]);
  }
});

test('同一串已认证请求对同一个服务连续重放两遍，裁决不变且 id 不换', () => {
  const c = clock();
  const svc = createSessionService({ ttlMs: 60_000, maxPerUser: 2, now: c.now });
  const full = canonicalTrace();
  const loginTrace = full.filter((s) => s.op === 'login');
  const callTrace = full.filter((s) => s.op === 'call').map((s) => ({ ...s }));
  const base = runTrace(svc, loginTrace, c);
  const aliases = { A: base.finalIds.A, B: base.finalIds.B };
  // 重放的是「已录制的请求串」：调用步骤带着登录时签发的具体 sessionId 别名表
  const player = (tr) => runTrace(svc, tr.map((s) => ({ ...s })), c, { ids: aliases });
  const v1 = player(callTrace);
  const v2 = player(callTrace);
  assert.equal(firstDivergence(v1, v2), null);
  for (const st of v2.states) {
    assert.equal(st.state.authenticated, true);
    assert.equal(st.state.sessionId, aliases[st.ref]); // 重放没有导致换 id
  }
});

test('对照：旧的每次请求轮换 id 实现会让两台设备在同一串轨迹里冲突', () => {
  const trace = canonicalTrace();
  const run = runTrace(createBuggyRotationService({ now: createVirtualClock(0).now }), trace, createVirtualClock(0));
  const calls = run.states.filter((s) => s.op === 'call');
  const conflicts = calls.filter((s) => s.state.authenticated === false);
  assert.ok(conflicts.length > 0, 'buggy 实现应当复现互踢冲突');
  // 而正确实现同样轨迹零冲突（与上一个测试互证）
  const fixed = runTrace(createSessionService({ ttlMs: 60_000, now: createVirtualClock(0).now }), trace, createVirtualClock(0));
  assert.equal(fixed.states.filter((s) => s.op === 'call' && !s.state.authenticated).length, 0);
});

test('createSessions 原有 API 与新增 meta/peek 兼容', () => {
  const s = createSessions({ ttlMs: 100 });
  const id = s.create('u1', { deviceFingerprint: 'dev_x' });
  const snap = s.peek(id);
  assert.equal(snap.userId, 'u1');
  assert.equal(snap.deviceFingerprint, 'dev_x');
  assert.equal(s.touch(id).deviceFingerprint, 'dev_x');
  assert.equal(s.touch(id).sessionId, id);
});
