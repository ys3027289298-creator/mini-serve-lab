
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  signHeaders,
  signRequest,
  withSignatureHeaders,
  verifySignature,
  authenticate,
  ReplayGuard,
  simulateCdnForward,
  newNonce,
  buildCanonical,
  SIGN_WINDOW_SECONDS,
  SIGNABLE_FIELD_COUNT,
  REPLAY_DUPLICATE_AT,
  SIG_HEADERS,
} from '../src/sig.mjs';

const SECRET = 'unit-test-secret';
const T0 = 1_700_000_000; // 固定时钟，测试不依赖真实时间

function clientRequest(over = {}) {
  return {
    method: 'POST',
    target: '/api/orders?channel=cdn',
    headers: {
      host: 'api.example.com',
      'content-type': 'application/json',
      'x-trace-id': 'trace-1',
    },
    body: JSON.stringify({ orderId: 'o-1', amount: 99 }),
    ...over,
  };
}

// 客户端签名 -> 上线请求 -> 过一遍 CDN 改写，返回各阶段产物。
function cdnSigned(over = {}, signOptions = {}) {
  const request = clientRequest(over);
  const signed = signRequest(request, {
    secret: SECRET,
    now: T0,
    date: T0,
    nonce: 'nonce-fixed-0001',
    ...signOptions,
  });
  const wire = withSignatureHeaders(request, signed);
  const forwarded = simulateCdnForward(wire);
  return { request, signed, wire, forwarded };
}

test('三个落地常数：可签字段 3 个、窗口 300 秒、重放阈值 2', () => {
  assert.equal(SIGNABLE_FIELD_COUNT, 3);
  assert.equal(SIGN_WINDOW_SECONDS, 300);
  assert.equal(REPLAY_DUPLICATE_AT, 2);
  // 三个签字段都出现在规范化原文里，signature 头自身不在其中
  const canonical = buildCanonical({
    method: 'POST',
    target: '/a',
    digest: 'sha256=abc',
    date: String(T0),
    nonce: 'n',
  });
  assert.ok(canonical.includes(`${SIG_HEADERS.digest}: sha256=abc`));
  assert.ok(canonical.includes(`${SIG_HEADERS.date}: ${T0}`));
  assert.ok(canonical.includes(`${SIG_HEADERS.nonce}: n`));
  assert.ok(canonical.startsWith('POST /a\n'));
});

test('事故复现：旧方案签 host/date/content-type，CDN 改头后原文不一致', () => {
  const oldInclude = ['host', 'date', 'content-type'];
  const before = signHeaders(
    { host: 'api.example.com', date: String(T0), 'content-type': 'application/json' },
    { include: oldInclude },
  );
  const after = signHeaders(
    {
      host: 'origin.internal:8080',
      date: String(T0),
      'content-type': 'application/json; charset=utf-8',
    },
    { include: oldInclude },
  );
  assert.notEqual(before, after);
  assert.ok(before.startsWith('host: api.example.com'));
});

test('CDN 改写 Host、Content-Type 并追加头之后，sigv2 验签通过', () => {
  const { forwarded, signed } = cdnSigned();
  // 前置：CDN 确实改了题面里那两个头
  assert.equal(forwarded.headers.host, 'origin.internal:8080');
  assert.match(forwarded.headers['content-type'], /charset=utf-8/);
  assert.equal(forwarded.headers['content-encoding'], 'gzip');

  const result = verifySignature(forwarded, { secret: SECRET, now: T0 });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.code, 'OK');
  assert.equal(result.signatureOk, true);
  assert.equal(result.nonce, 'nonce-fixed-0001');
  // 服务端重拼的原文与客户端签名原文一致
  assert.equal(result.canonical, signed.canonical);
});

test('同一份请求纯验签两次结果深相等，同一输入签名也确定', () => {
  const { forwarded } = cdnSigned();
  const first = verifySignature(forwarded, { secret: SECRET, now: T0 });
  const second = verifySignature(forwarded, { secret: SECRET, now: T0 });
  assert.deepEqual(first, second);
  assert.equal(first.ok, true);

  const s1 = signRequest(clientRequest(), { secret: SECRET, now: T0, date: T0, nonce: 'same-nonce' });
  const s2 = signRequest(clientRequest(), { secret: SECRET, now: T0, date: T0, nonce: 'same-nonce' });
  assert.equal(s1.signature, s2.signature);
  assert.equal(s1.canonical, s2.canonical);
});

test('窗口内重放：第一次放行，第二次判 REPLAY；两次密码学校验都通过', () => {
  const guard = new ReplayGuard({ windowSeconds: SIGN_WINDOW_SECONDS, clock: () => T0 });
  const { forwarded } = cdnSigned();

  const first = authenticate(forwarded, { secret: SECRET, guard, now: T0 });
  assert.equal(first.accepted, true);
  assert.equal(first.stage, 'replay');
  assert.equal(first.code, 'OK');
  assert.equal(first.replay.occurrences, 1);

  // 攻击者截获后原样重发（同一个请求对象、同一个时钟时刻）
  const second = authenticate(forwarded, { secret: SECRET, guard, now: T0 });
  assert.equal(second.accepted, false);
  assert.equal(second.stage, 'replay');
  assert.equal(second.code, 'REPLAY');
  assert.equal(second.replay.duplicate, true);
  assert.equal(second.replay.occurrences, REPLAY_DUPLICATE_AT);

  // 题面的确定性要求落在签名校验层：重放请求的验签结果与首次完全一致，
  // 被挡是重放闸的有状态判定，不是签名变了。
  assert.deepEqual(second.verification, first.verification);
  assert.equal(second.verification.ok, true);
});

test('不挂重放闸时，同一请求重放多少次纯验签都 OK', () => {
  const { forwarded } = cdnSigned();
  for (const t of [T0, T0 + 1, T0 + 120]) {
    const r = authenticate(forwarded, { secret: SECRET, now: t });
    assert.equal(r.accepted, true);
    assert.equal(r.stage, 'none');
  }
});

test('窗口边界：恰好 300 秒仍有效/仍记得，301 秒过期并可忘掉', () => {
  const guard = new ReplayGuard({ clock: () => T0 });
  guard.check('boundary', { now: T0 });
  assert.equal(guard.check('boundary', { now: T0 + 300 }).duplicate, true);
  // 超过窗口：sweep 清掉记录，同一个 nonce 重新登记（窗口外可以忘掉）
  const afterWindow = guard.check('boundary', { now: T0 + 301 });
  assert.equal(afterWindow.duplicate, false);
  assert.equal(afterWindow.occurrences, 1);

  const { forwarded } = cdnSigned();
  assert.equal(verifySignature(forwarded, { secret: SECRET, now: T0 + 300 }).ok, true);
  const stale = verifySignature(forwarded, { secret: SECRET, now: T0 + 301 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_DATE');
  assert.equal(stale.skewSeconds, 301);
});

test('窗口内不同时刻重放仍被挡，窗口外旧日期先被新鲜度拦下', () => {
  const guard = new ReplayGuard({ clock: () => T0 });
  assert.equal(guard.check('n', { now: T0 }).duplicate, false);
  assert.equal(guard.check('n', { now: T0 + 299 }).duplicate, true);
  assert.equal(guard.size, 1);

  const { forwarded } = cdnSigned();
  const oldDate = verifySignature(forwarded, { secret: SECRET, now: T0 + 10_000 });
  assert.equal(oldDate.code, 'STALE_DATE');
});

test('篡改请求体：摘要不符', () => {
  const { forwarded } = cdnSigned();
  const tampered = { ...forwarded, body: JSON.stringify({ orderId: 'o-1', amount: 1 }) };
  const r = verifySignature(tampered, { secret: SECRET, now: T0 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'DIGEST_MISMATCH');
});

test('中间层改写路径：签名失败（只签体不签行的反例被堵住）', () => {
  const { forwarded } = cdnSigned();
  const pathRewritten = { ...forwarded, target: '/api/orders-attacker?channel=cdn' };
  const r = verifySignature(pathRewritten, { secret: SECRET, now: T0 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BAD_SIGNATURE');
});

test('改 nonce、微调日期、破坏签名值都会验签失败', () => {
  const { forwarded } = cdnSigned();

  const badNonce = { ...forwarded, headers: { ...forwarded.headers, [SIG_HEADERS.nonce]: 'someone-else' } };
  assert.equal(verifySignature(badNonce, { secret: SECRET, now: T0 }).code, 'BAD_SIGNATURE');

  const badDate = { ...forwarded, headers: { ...forwarded.headers, [SIG_HEADERS.date]: String(T0 + 10) } };
  assert.equal(verifySignature(badDate, { secret: SECRET, now: T0 }).code, 'BAD_SIGNATURE');

  const badSig = {
    ...forwarded,
    headers: { ...forwarded.headers, [SIG_HEADERS.signature]: 'hmac-sha256=AAAAAAAAAAAAAAAAAAAAAAAAAAA' },
  };
  assert.equal(verifySignature(badSig, { secret: SECRET, now: T0 }).code, 'BAD_SIGNATURE');
});

test('用错密钥验签失败', () => {
  const { forwarded } = cdnSigned();
  const r = verifySignature(forwarded, { secret: 'another-secret', now: T0 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BAD_SIGNATURE');
});

test('缺少签名相关头返回 MISSING_SIGNED_FIELDS', () => {
  const { forwarded } = cdnSigned();
  const stripped = {
    ...forwarded,
    headers: { ...forwarded.headers, [SIG_HEADERS.signature]: undefined },
  };
  delete stripped.headers[SIG_HEADERS.signature];
  const r = verifySignature(stripped, { secret: SECRET, now: T0 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'MISSING_SIGNED_FIELDS');
});

test('非法日期返回 BAD_DATE', () => {
  const { forwarded } = cdnSigned();
  const bad = { ...forwarded, headers: { ...forwarded.headers, [SIG_HEADERS.date]: 'not-a-number' } };
  assert.equal(verifySignature(bad, { secret: SECRET, now: T0 }).code, 'BAD_DATE');
});

test('nonce 默认 128 bit 随机且两次不同', () => {
  const a = newNonce();
  const b = newNonce();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test('ReplayGuard 容量超限时淘汰最早条目，内存有硬顶', () => {
  const guard = new ReplayGuard({ maxEntries: 2, clock: () => T0 });
  guard.check('a', { now: T0 });
  guard.check('b', { now: T0 });
  guard.check('c', { now: T0 });
  assert.equal(guard.size, 2);
  assert.equal(guard.has('a', T0), false);
  assert.equal(guard.has('b', T0), true);
  assert.equal(guard.has('c', T0), true);
});

test('ReplayGuard.sweep 只清过期记录并返回清理数', () => {
  const guard = new ReplayGuard({ windowSeconds: 60, clock: () => T0 });
  guard.check('fresh', { now: T0 });
  guard.check('old', { now: T0 - 100 });
  assert.equal(guard.sweep(T0), 1);
  assert.equal(guard.size, 1);
  assert.equal(guard.has('fresh', T0), true);
});

test('完整截获重放链路：首单通过，重发被挡，签名层始终合法', () => {
  const guard = new ReplayGuard({ clock: () => T0 });
  const { forwarded } = cdnSigned();

  const originFirst = authenticate(forwarded, { secret: SECRET, guard, now: T0 });
  assert.equal(originFirst.accepted, true);

  // 网络上截获的那份请求被原样重发（CDN 再次转发，头可能又被改写）
  const replayViaCdn = simulateCdnForward(forwarded);
  const originReplay = authenticate(replayViaCdn, { secret: SECRET, guard, now: T0 + 2 });
  assert.equal(originReplay.accepted, false);
  assert.equal(originReplay.code, 'REPLAY');
  assert.equal(originReplay.verification.ok, true);
});

test('secret 缺失时签名/验签直接报错，不静默放行', () => {
  const req = clientRequest();
  assert.throws(() => signRequest(req), /secret/);
  const { forwarded } = cdnSigned();
  assert.throws(() => verifySignature(forwarded), /secret/);
});
