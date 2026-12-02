
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenAuthority, statefulRecordBytes, tokenBytes, tokenRevocationDelayMs } from '../src/tokens.mjs';

function clock(start = 1000) { let t = start; return { now: () => t, set: (ms) => { t = ms; }, tick: (ms) => { t += ms; } }; }

test('令牌签发与校验往返', () => {
  const c = clock();
  const auth = createTokenAuthority({ secret: 'a-very-secret-key-at-least-16', ttlMs: 60_000, now: c.now });
  const token = auth.issue({ userId: 'u1', sessionId: 's1' });
  assert.equal(typeof token, 'string');
  assert.equal(token.split('.').length, 2);
  const payload = auth.verify(token);
  assert.equal(payload.sub, 'u1');
  assert.equal(payload.sid, 's1');
  assert.equal(payload.exp - payload.iat, 60_000);
});

test('签名被篡改或用错密钥 → 拒绝', () => {
  const c = clock();
  const auth = createTokenAuthority({ secret: 'a-very-secret-key-at-least-16', now: c.now });
  const token = auth.issue({ userId: 'u1' });
  const [body, sig] = token.split('.');
  assert.equal(auth.verify(`${body}.${sig.slice(0, -2)}xx`), null);
  // 篡改载荷内容但保留旧签名 → HMAC 校验失败（base64 里没有明文 u1，需解码改）
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  payload.sub = 'u2';
  const tamperedBody = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  assert.equal(auth.verify(`${tamperedBody}.${sig}`), null);
  const other = createTokenAuthority({ secret: 'another-different-secret-key-32', now: c.now });
  assert.equal(other.verify(token), null);
  assert.equal(auth.verify('not-a-token'), null);
  assert.equal(auth.verify(null), null);
});

test('过期令牌拒绝；撤销后最长仍有一个 TTL 的生效窗口（登出时效短板）', () => {
  const c = clock(0);
  const ttl = 60_000;
  const auth = createTokenAuthority({ secret: 'a-very-secret-key-at-least-16', ttlMs: ttl, now: c.now });
  const token = auth.issue({ userId: 'u1' }); // iat=0, exp=60000
  c.set(ttl - 1);
  assert.ok(auth.verify(token));
  c.set(ttl);
  assert.equal(auth.verify(token), null);

  // 模拟 t=10000 主动登出/撤销：无状态令牌无法召回，t∈[10000,60000) 仍被接受
  const revokeAt = 10_000;
  const delay = tokenRevocationDelayMs({ issuedAt: 0, ttlMs: ttl, revokeAt });
  assert.equal(delay, 50_000);
  c.set(revokeAt);
  assert.ok(auth.verify(token)); // 撤销动作对纯令牌无效
});

test('存储成本记账：有状态记录按实际 JSON 字节，令牌服务端 0、客户端数百字节', () => {
  const record = {
    id: 's123', userId: 'u42', expireAt: 1_700_000_000_000, at: 1_699_999_900_000,
    lastSeenAt: 1_699_999_999_000, deviceFingerprint: 'dev_0123456789abcdef0123456789abcdef',
    hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: '0123456789abcdef0123456789abcdef', ip: '10.0.0.1', dc: 'dc-a',
  };
  const rb = statefulRecordBytes(record);
  assert.ok(rb > 150 && rb < 400, `record bytes=${rb}`);
  const auth = createTokenAuthority({ secret: 'a-very-secret-key-at-least-16' });
  const tb = tokenBytes(auth.issue({ userId: 'u42', sessionId: 's123' }));
  assert.ok(tb > 100 && tb < 600, `token bytes=${tb}`);
});

test('secret 过短拒绝构造', () => {
  assert.throws(() => createTokenAuthority({ secret: 'short' }), /secret/);
});
