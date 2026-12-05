
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createToken,
  generateToken,
  createTokenStore,
  doubleSubmit,
  checkOrigin,
  parseOriginHost,
  findCustomEvidence,
  normalizePath,
  isExempt,
  isLegacyPrefixExempt,
  isNaivePrefixMatch,
  needsProtection,
  signCallbackRequest,
  verifyCallbackSignature,
  canonicalCallbackString,
  decideCsrf,
  compareTokenSchemes,
  withinTolerance,
  ROUTING_BASIS,
} from '../src/csrf.mjs';

// 用真正区分内容的桩，只看长度的话 u1 和 u2 会碰
const h = (s) => {
  let x = 0;
  for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) >>> 0;
  return 'h' + x.toString(16);
};
test('令牌由 seed 决定', () => {
  assert.equal(createToken(h, 'u1'), createToken(h, 'u1'));
});
test('不同 seed 不同令牌', () => {
  assert.notEqual(createToken(h, 'u1'), createToken(h, 'u2'));
});
test('随机令牌是 64 位十六进制且两次不同', () => {
  const a = generateToken();
  const b = generateToken();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});
test('令牌存储签发后可校验、轮换后旧令牌失效、可吊销', () => {
  const store = createTokenStore();
  const t = store.issue('s1', 'fixed-token-value');
  assert.equal(t, 'fixed-token-value');
  assert.equal(store.verify('s1', 'fixed-token-value'), true);
  assert.equal(store.verify('s1', 'other'), false);
  assert.equal(store.verify('s2', 'fixed-token-value'), false);
  store.issue('s1', 'rotated-token');
  assert.equal(store.verify('s1', 'fixed-token-value'), false);
  assert.equal(store.verify('s1', 'rotated-token'), true);
  assert.equal(store.revoke('s1'), true);
  assert.equal(store.verify('s1', 'rotated-token'), false);
  assert.equal(store.size(), 0);
});
test('双提交一致通过', () => {
  assert.equal(doubleSubmit('abc', 'abc').ok, true);
});
test('缺失拒绝', () => {
  assert.equal(doubleSubmit(null, 'abc').reason, 'missing');
});
test('长度不同直接拒', () => {
  assert.equal(doubleSubmit('ab', 'abc').reason, 'mismatch');
});
test('内容不同拒绝', () => {
  assert.equal(doubleSubmit('abc', 'abd').reason, 'mismatch');
});
test('同源放行', () => {
  assert.equal(checkOrigin('https://a.com/x', 'a.com').ok, true);
});
test('跨源拒绝', () => {
  assert.equal(checkOrigin('https://b.com', 'a.com').reason, 'cross_origin');
});
test('无来源默认拒绝', () => {
  assert.equal(checkOrigin(null, 'a.com').reason, 'no_origin');
});
test('允许无来源时放行', () => {
  assert.equal(checkOrigin(null, 'a.com', { allowMissing: true }).ok, true);
});
test('parseOriginHost 取 host 且拒绝非法来源', () => {
  assert.equal(parseOriginHost('https://a.com:8443/x'), 'a.com:8443');
  assert.equal(parseOriginHost('not-a-url'), null);
  assert.equal(parseOriginHost(null), null);
});
test('读方法不需要保护', () => {
  assert.equal(needsProtection('GET'), false);
  assert.equal(needsProtection('head'), false);
  assert.equal(needsProtection('OPTIONS'), false);
});
test('写方法需要保护', () => {
  assert.equal(needsProtection('POST'), true);
  assert.equal(needsProtection('put'), true);
  assert.equal(needsProtection('DELETE'), true);
});

// —— 白名单：事故修复后必须精确到完整路径 ——
test('路径归一化去掉 query/fragment 与末尾斜杠', () => {
  assert.equal(normalizePath('/pay/callback?x=1'), '/pay/callback');
  assert.equal(normalizePath('/pay/callback#frag'), '/pay/callback');
  assert.equal(normalizePath('/pay/callback/'), '/pay/callback');
  assert.equal(normalizePath('pay/callback'), '/pay/callback');
  assert.equal(normalizePath('/'), '/');
});
test('白名单精确命中完整路径', () => {
  assert.equal(isExempt('/cb', ['/cb']), true);
  assert.equal(isExempt('/cb/x', ['/cb/x']), true);
  assert.equal(isExempt('/pay/callback/notify', ['/pay/callback/notify']), true);
  // 归一化后等价的完整路径也算同一条
  assert.equal(isExempt('/pay/callback/notify/', ['/pay/callback/notify']), true);
});
test('前缀条目不再放行子路径（前缀匹配事故的修复）', () => {
  // 旧基线测试曾断言 isExempt('/cb/x', ['/cb']) === true，那正是前缀误放
  assert.equal(isExempt('/cb/x', ['/cb']), false);
  assert.equal(isExempt('/api/x', ['/cb']), false);
  // 与回调共享前缀的内部接口不得被白名单放行
  assert.equal(isExempt('/pay/callback/internal/refund', ['/pay/callback/notify']), false);
  assert.equal(isExempt('/pay/callback-admin/rotate-key', ['/pay/callback/notify']), false);
});
test('旧前缀口径对照：事故实现确实会误放共享前缀内部接口', () => {
  assert.equal(isLegacyPrefixExempt('/pay/callback/notify', ['/pay/callback']), true);
  assert.equal(isLegacyPrefixExempt('/pay/callback/internal/refund', ['/pay/callback']), true);
  assert.equal(isLegacyPrefixExempt('/pay/refund/notify', ['/pay/callback']), false);
  // 朴素 startsWith 更宽，连连字符兄弟路径都命中
  assert.equal(isNaivePrefixMatch('/pay/callback-admin/rotate-key', ['/pay/callback']), true);
});

// —— 回调签名 ——
const SIG_POLICY = { secret: 'k', now: () => 1_700_000_000_000, maxSkewMs: 300_000 };
const sigReq = () => {
  const timestamp = 1_700_000_000_000;
  const body = '{"ok":true}';
  return {
    method: 'POST', path: '/pay/callback/notify', body,
    headers: {
      'x-callback-timestamp': String(timestamp),
      'x-callback-signature': signCallbackRequest({ method: 'POST', path: '/pay/callback/notify', timestamp, body, secret: 'k' }),
    },
  };
};
test('回调签名往返通过', () => {
  assert.equal(verifyCallbackSignature(sigReq(), SIG_POLICY).ok, true);
  assert.equal(canonicalCallbackString({ method: 'post', path: '/pay/callback/notify/', timestamp: 1, body: 'a' }),
    'POST\n/pay/callback/notify\n1\na');
});
test('回调缺签名 / 缺时间戳 / 时间过期 / 签名篡改分别拒绝', () => {
  const ok = sigReq();
  assert.equal(verifyCallbackSignature({ ...ok, headers: { 'x-callback-timestamp': ok.headers['x-callback-timestamp'] } }, SIG_POLICY).reason,
    'signature_missing');
  assert.equal(verifyCallbackSignature({ ...ok, headers: { 'x-callback-signature': ok.headers['x-callback-signature'] } }, SIG_POLICY).reason,
    'timestamp_missing');
  const stale = sigReq();
  stale.headers['x-callback-timestamp'] = String(1_700_000_000_000 - 600_000);
  assert.equal(verifyCallbackSignature(stale, SIG_POLICY).reason, 'timestamp_stale');
  const tampered = sigReq();
  tampered.body = '{"ok":false}';
  assert.equal(verifyCallbackSignature(tampered, SIG_POLICY).reason, 'signature_mismatch');
  const badSig = sigReq();
  badSig.headers['x-callback-signature'] = badSig.headers['x-callback-signature'].replace(/^./, (c) => (c === '0' ? '1' : '0'));
  assert.equal(verifyCallbackSignature(badSig, SIG_POLICY).reason, 'signature_mismatch');
});

// —— 统一决策 ——
const TOKEN = 't'.repeat(64);
function policy(over = {}) {
  const store = createTokenStore();
  store.issue('u1', TOKEN);
  return {
    host: 'shop.example.com',
    callbackPaths: ['/pay/callback/notify'],
    callbackSecret: 'k',
    tokenStore: store,
    sessionId: 'u1',
    now: () => 1_700_000_000_000,
    ...over,
  };
}
test('读方法直接放行且不看任何头', () => {
  const d = decideCsrf({ method: 'GET', path: '/x', headers: {} }, policy());
  assert.equal(d.allow, true);
  assert.equal(d.code, 'ALLOW_READ');
});
test('同源表单带令牌放行、不带/错令牌拒绝', () => {
  const p = policy();
  assert.equal(decideCsrf({ method: 'POST', path: '/api/orders', headers: { origin: 'https://shop.example.com', 'x-csrf-token': TOKEN } }, p).code,
    'ALLOW_TOKEN_SAME_ORIGIN');
  assert.equal(decideCsrf({ method: 'POST', path: '/api/orders', headers: { origin: 'https://shop.example.com' } }, p).code,
    'DENY_TOKEN_MISSING');
  assert.equal(decideCsrf({ method: 'POST', path: '/api/orders', headers: { origin: 'https://shop.example.com', 'x-csrf-token': 'nope' } }, p).code,
    'DENY_TOKEN_MISMATCH');
});
test('跨源请求无令牌按跨站伪造拒绝，UA 伪装不改变结果', () => {
  const p = policy();
  const attack = { method: 'POST', path: '/api/orders', headers: { origin: 'https://evil.example' }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126' };
  const d1 = decideCsrf(attack, p);
  const d2 = decideCsrf({ ...attack, userAgent: 'curl/8.0' }, p);
  assert.equal(d1.code, 'DENY_CROSS_ORIGIN_NO_TOKEN');
  assert.deepEqual([d1.allow, d1.code], [d2.allow, d2.code]);
});
test('后缀伪造来源按跨源处理', () => {
  const d = decideCsrf({ method: 'POST', path: '/api/orders', headers: { origin: 'https://shop.example.com.evil.com' } }, policy());
  assert.equal(d.code, 'DENY_CROSS_ORIGIN_NO_TOKEN');
});
test('精确回调路径签名有效放行；签名失败拒绝且不回退令牌通道', () => {
  const ts = 1_700_000_000_000;
  const body = '{"a":1}';
  const headers = {
    'x-callback-timestamp': String(ts),
    'x-callback-signature': signCallbackRequest({ method: 'POST', path: '/pay/callback/notify', timestamp: ts, body, secret: 'k' }),
  };
  const ok = decideCsrf({ method: 'POST', path: '/pay/callback/notify', headers, body }, policy());
  assert.equal(ok.allow, true);
  assert.equal(ok.code, 'ALLOW_SIGNATURE');
  const bad = decideCsrf({ method: 'POST', path: '/pay/callback/notify', headers, body: 'tampered' }, policy());
  assert.equal(bad.allow, false);
  assert.equal(bad.code, 'DENY_SIGNATURE_MISMATCH');
});
test('共享前缀内部接口不进签名通道，留在令牌通道被拒', () => {
  const d = decideCsrf({ method: 'POST', path: '/pay/callback/internal/refund', headers: { origin: 'https://shop.example.com' } }, policy());
  assert.equal(d.allow, false);
  assert.equal(d.code, 'DENY_TOKEN_MISSING');
  assert.equal(d.channel, 'token');
});
test('无 Origin 时：有自定义头佐证且令牌通过则放行', () => {
  const d = decideCsrf({ method: 'POST', path: '/api/orders', headers: { 'x-requested-with': 'legacy/1', 'x-csrf-token': TOKEN } }, policy());
  assert.equal(d.code, 'ALLOW_TOKEN_NO_ORIGIN_EVIDENCE');
  assert.equal(d.evidence, 'x-requested-with');
});
test('无 Origin 时：佐证头存在但令牌失败则拒绝', () => {
  const d = decideCsrf({ method: 'POST', path: '/api/orders', headers: { 'x-client-id': 'dev-1', 'x-csrf-token': 'bad' } }, policy());
  assert.equal(d.code, 'DENY_NO_ORIGIN_TOKEN_INVALID');
});
test('无 Origin 且无自定义头：fail-closed 拒绝', () => {
  const d = decideCsrf({ method: 'POST', path: '/api/orders', headers: {} }, policy());
  assert.equal(d.code, 'DENY_NO_ORIGIN_NO_EVIDENCE');
});
test('findCustomEvidence 做大小写归一且按优先级返回', () => {
  assert.equal(findCustomEvidence({ 'X-Requested-With': 'x' }), 'x-requested-with');
  assert.equal(findCustomEvidence({ 'x-other': '1' }, ['x-other']), 'x-other');
  assert.equal(findCustomEvidence({}), null);
});
test('分流依据常量固定为来源类型码 1，且文案声明 UA 不参与', () => {
  assert.equal(ROUTING_BASIS.code, 1);
  assert.equal(ROUTING_BASIS.key, 'initiator-source-type');
  assert.match(ROUTING_BASIS.rule, /发起方/);
});
test('容差判定符合两成口径', () => {
  assert.equal(withinTolerance(100, 100, 0.2), true);
  assert.equal(withinTolerance(80, 100, 0.2), true);
  assert.equal(withinTolerance(79, 100, 0.2), false);
});
test('方案对照按安全降序、存储升序选择同步令牌，存储成本算对', () => {
  const cmp = compareTokenSchemes({ activeSessions: 10000, tokenChars: 64, attackBlocks: { synchronizer: 4, 'double-submit': 2 }, attackTotal: 4 });
  assert.equal(cmp.chosen, 'synchronizer-token');
  assert.deepEqual(cmp.ranking, ['synchronizer-token', 'double-submit']);
  assert.equal(cmp.schemes[0].serverStorageBytes, 640000);
  assert.equal(cmp.schemes[1].serverStorageBytes, 0);
});
