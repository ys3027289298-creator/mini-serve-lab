
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolve,
  follow,
  keepMethod,
  safeTarget,
  decodeTarget,
  normalizeTarget,
  hostAllowed,
  checkRedirect,
  RedirectConfig,
  signRedirect,
  verifyRedirectSignature,
} from '../src/redirect.mjs';

// ---- 既有能力：链长、循环、方法保持、相对地址解析 ----
test('绝对地址原样返回', () => {
  assert.equal(resolve('https://a.com/x', 'https://b.com/y'), 'https://b.com/y');
});
test('根路径补主机', () => {
  assert.equal(resolve('https://a.com/x', '/y'), 'https://a.com/y');
});
test('相对路径基于当前目录', () => {
  assert.equal(resolve('https://a.com/d/x', 'y'), 'https://a.com/d/y');
});
test('正常链可跟随', () => {
  assert.equal(follow(['a', 'b', 'c']).ok, true);
});
test('超过跳数被拒', () => {
  assert.equal(follow(['a', 'b', 'c', 'd', 'e', 'f'], { maxHops: 3 }).reason, 'too_many_hops');
});
test('循环被识别', () => {
  assert.equal(follow(['a', 'b', 'a']).reason, 'loop');
});
test('307 保持方法', () => {
  assert.equal(keepMethod(307).keep, true);
});
test('301 变 GET', () => {
  assert.equal(keepMethod(301).becomes, 'GET');
});

// ---- 白名单范围：绝对地址、协议相对地址、通配边界 ----
test('内部跳转放行', () => {
  assert.equal(safeTarget('/login', []).ok, true);
});
test('白名单域放行', () => {
  assert.equal(safeTarget('https://a.com/x', ['a.com']).ok, true);
});
test('非白名单域被拒', () => {
  assert.equal(safeTarget('https://evil.com/x', ['a.com']).reason, 'open_redirect');
});
test('协议相对地址规范化后暴露外部主机并被拒', () => {
  const t = normalizeTarget('//evil.com/x');
  assert.equal(t.kind, 'external');
  assert.equal(t.host, 'evil.com');
  assert.equal(safeTarget('//evil.com/x', ['a.com']).reason, 'open_redirect');
});
test('反斜杠变体按斜杠归一，照样拦', () => {
  assert.equal(safeTarget('/\\evil.com', ['a.com']).reason, 'open_redirect');
  assert.equal(safeTarget('\\/\\evil.com', ['a.com']).reason, 'open_redirect');
});
test('通配只放行单标签子域', () => {
  assert.equal(hostAllowed('a.partner.com', ['*.partner.com']), '*.partner.com');
  assert.equal(hostAllowed('partner.com', ['*.partner.com']), null);
  assert.equal(hostAllowed('b.a.partner.com', ['*.partner.com']), null);
});
test('后缀拼接混不过白名单', () => {
  assert.equal(hostAllowed('evilpartner.com', ['*.partner.com']), null);
  assert.equal(hostAllowed('a.partner.com.evil.com', ['*.partner.com']), null);
});
test('非 http(s) scheme 直接拒', () => {
  assert.equal(safeTarget('javascript:alert(1)', ['a.com']).reason, 'bad_scheme');
  assert.equal(safeTarget('data:text/html,x', ['a.com']).reason, 'bad_scheme');
});
test('畸形或空主机被拒而不是放行', () => {
  // https:///path 折叠后主机是 path，不在名单里照样拒
  assert.equal(safeTarget('https:///path', ['a.com']).ok, false);
  // 主机位含空白等非法字符，按畸形拒绝
  assert.equal(safeTarget('https://evi l.com/x', ['a.com']).reason, 'malformed');
});

// ---- 编码顺序：先完整解码，再校验，校验后不再解码 ----
test('多重编码的外部地址解码后露出主机并被拒', () => {
  const twice = encodeURIComponent(encodeURIComponent('https://evil.com/x'));
  assert.equal(decodeTarget(twice), 'https://evil.com/x');
  assert.equal(checkRedirect(twice, ['a.com']).reason, 'open_redirect');
});
test('双层编码的协议相对地址，只解一次会漏，循环解码能拦住', () => {
  // 第一次解码得到 %2F%2Fevil.com（看着像相对路径），第二次才是 //evil.com
  const twice = encodeURIComponent(encodeURIComponent('//evil.com'));
  assert.equal(decodeTarget(twice), '//evil.com');
  assert.equal(checkRedirect(twice, ['a.com']).reason, 'open_redirect');
});
test('多重编码的白名单地址解码后正常放行', () => {
  const twice = encodeURIComponent(encodeURIComponent('https://partner.com/cb'));
  const v = checkRedirect(twice, ['partner.com']);
  assert.equal(v.ok, true);
  assert.equal(v.decoded, 'https://partner.com/cb');
});
test('单层编码的站内路径解码后仍判内部', () => {
  const v = checkRedirect(encodeURIComponent('/login?next=/home'), ['a.com']);
  assert.equal(v.ok, true);
  assert.equal(v.external, false);
});
test('裸百分号解不动也不抛错，按原样交判定', () => {
  assert.doesNotThrow(() => checkRedirect('%zz%aa', ['a.com']));
  assert.equal(checkRedirect('%zz%aa', ['a.com']).ok, true);
});
test('同一跳转请求重放两次，判定完全一致', () => {
  const raw = encodeURIComponent(encodeURIComponent('//evil.com/x'));
  const a = checkRedirect(raw, ['a.com', '*.partner.com']);
  const b = checkRedirect(raw, ['a.com', '*.partner.com']);
  assert.deepEqual(a, b);
  assert.equal(a.reason, 'open_redirect');
});

// ---- 配置审批：热更、审批门禁、审计留痕 ----
test('缺申请人或审批人，变更不生效', () => {
  const cfg = new RedirectConfig(['a.com'], { now: () => 1000 });
  assert.equal(cfg.update('partner.com', 'add', { applicant: 'ops' }).reason, 'approval_required');
  assert.equal(cfg.update('partner.com', 'add', { approver: 'sec' }).reason, 'approval_required');
  assert.deepEqual(cfg.hosts(), ['a.com']);
});
test('审批通过的新增生效，审计记录可追溯到人', () => {
  const cfg = new RedirectConfig([], { now: () => 1000 });
  const r = cfg.update('partner.com', 'add', { applicant: 'ops', approver: 'sec' });
  assert.equal(r.applied, true);
  assert.deepEqual(cfg.auditLog(), [
    { id: 1, at: 1000, action: 'add', host: 'partner.com', applicant: 'ops', approver: 'sec' },
  ]);
});
test('重复新增被拒且不留审计', () => {
  const cfg = new RedirectConfig(['a.com']);
  assert.equal(cfg.update('a.com', 'add', { applicant: 'ops', approver: 'sec' }).reason, 'duplicate');
  assert.equal(cfg.auditLog().length, 0);
});
test('移除合作方生效并留痕，移除不存在的条目被拒', () => {
  const cfg = new RedirectConfig(['a.com', 'old.com']);
  assert.equal(cfg.update('nope.com', 'remove', { applicant: 'ops', approver: 'sec' }).reason, 'not_listed');
  const r = cfg.update('old.com', 'remove', { applicant: 'ops', approver: 'sec' });
  assert.equal(r.applied, true);
  assert.deepEqual(cfg.hosts(), ['a.com']);
  assert.equal(cfg.auditLog()[0].action, 'remove');
});
test('名单热更：新增合作方后同一请求立即从拒绝变放行，无需发版', () => {
  const cfg = new RedirectConfig(['a.com']);
  const target = 'https://partner.com/cb';
  assert.equal(cfg.check(target).reason, 'open_redirect');
  cfg.update('partner.com', 'add', { applicant: 'ops', approver: 'sec' });
  assert.equal(cfg.check(target).ok, true);
});
test('配置化判定同样可重放', () => {
  const cfg = new RedirectConfig(['a.com', '*.partner.com']);
  const raw = encodeURIComponent('https://a.partner.com/x');
  assert.deepEqual(cfg.check(raw), cfg.check(raw));
});

// ---- 对照方案：签名跳转（不依赖名单，靠密钥） ----
test('签名跳转签发后可验通过', () => {
  const { target, sig } = signRedirect('https://partner.com/cb', 'k-secret');
  assert.equal(verifyRedirectSignature(target, sig, 'k-secret').ok, true);
});
test('目标被篡改则验签失败', () => {
  const { sig } = signRedirect('https://partner.com/cb', 'k-secret');
  assert.equal(verifyRedirectSignature('https://evil.com/cb', sig, 'k-secret').reason, 'bad_sig');
});
test('缺签名或密钥一律不放行', () => {
  const { target } = signRedirect('https://partner.com/cb', 'k-secret');
  assert.equal(verifyRedirectSignature(target, '', 'k-secret').reason, 'missing_sig');
  assert.equal(verifyRedirectSignature(target, 'sig', '').reason, 'secret_required');
});
