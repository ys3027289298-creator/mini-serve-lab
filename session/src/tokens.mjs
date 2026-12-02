
// 对照存法 B：签名令牌（无状态会话）。
// 服务端不保存会话记录，只签发 HMAC-SHA256 签名的令牌；校验只看签名与 exp。
// 代价（题目要求量化的两项）：
//   1) 登出时效：纯令牌无法即时作废，踢人最晚要等令牌 exp（除非加吊销名单，
//      而吊销名单重新引入共享存储）；
//   2) 存储成本：服务端每会话 0 字节；状态都在客户端令牌里（几百字节）。

import { createHmac, timingSafeEqual } from 'node:crypto';

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}
function b64urlDecode(s) {
  return Buffer.from(s, 'base64url');
}

export function createTokenAuthority({ secret = 'lab-session-secret', ttlMs = 60_000, now = () => Date.now() } = {}) {
  if (typeof secret !== 'string' || secret.length < 16) throw new RangeError('secret 至少 16 字符');
  function sign(payloadB64) {
    return createHmac('sha256', secret).update(payloadB64).digest('base64url');
  }
  return {
    ttlMs,
    issue({ userId, sessionId = null, ttlMs: overrideTtl } = {}) {
      const ttl = overrideTtl ?? ttlMs;
      const iat = now();
      const payload = { sub: userId, sid: sessionId, iat, exp: iat + ttl };
      const body = b64urlEncode(JSON.stringify(payload));
      return `${body}.${sign(body)}`;
    },
    verify(token) {
      if (typeof token !== 'string') return null;
      const parts = token.split('.');
      if (parts.length !== 2) return null;
      const [body, sig] = parts;
      const expected = sign(body);
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
      let payload;
      try { payload = JSON.parse(b64urlDecode(body).toString('utf8')); } catch { return null; }
      if (typeof payload.exp !== 'number' || payload.exp <= now()) return null;
      return payload;
    },
  };
}

// 存储成本口径：一条服务端会话记录的实际 JSON 字节数（与 bench 的记账一致）。
export function statefulRecordBytes(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}
export function tokenBytes(token) {
  return Buffer.byteLength(token, 'utf8');
}

// 登出时效模型：撤销发生在 revokeAt；之后令牌在 exp 前仍被 verify 接受，
// 所以「撤销到所有请求被拒」的最大延迟 = exp - revokeAt（这里等于剩余 TTL）。
export function tokenRevocationDelayMs({ issuedAt, ttlMs, revokeAt }) {
  const exp = issuedAt + ttlMs;
  return Math.max(0, exp - revokeAt);
}
