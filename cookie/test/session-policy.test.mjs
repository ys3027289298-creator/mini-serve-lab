
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/cookie.mjs';
import {
  SAME_SITE, SAME_SITE_CODE, registrableDomain, apexDomainForHost,
  domainMatches, pathMatches, sameSiteAllows, contextFromRequest, CookieJar,
} from '../src/jar.mjs';
import {
  BUSINESS, PRIMARY_ENTRY_STRING, parseEntryString, classifyEntry, ENTRY_KIND,
  modeForEntry, deliveredCookieOptions, authorizeWrite, withinTwoTenths, relativeError, stableHash,
} from '../src/policy.mjs';
import {
  createBrowserStorage, createStorageSessionClient, createTokenAuthority,
  measureStorageUsability, rankStorageOptions, chooseStorageOption, storageSensitivity,
  STORAGE_COST_ITEMS, costHours,
} from '../src/storage-options.mjs';
import {
  runProfile, replaySameEntryTwice, runVerification, buildConclusions,
  modeMatrixCheck, domainConclusionCheck, pathConclusionCheck,
  writeGateCheck, tokenMechanicsCheck, referencePathMatch, deriveBusinessRoot,
} from '../src/entry-sim.mjs';

// ---------- 站点与域 ----------

test('registrableDomain 取可注册域，处理子域与多级后缀', () => {
  assert.equal(registrableDomain('www.example.com'), 'example.com');
  assert.equal(registrableDomain('login.example.com'), 'example.com');
  assert.equal(registrableDomain('example.com'), 'example.com');
  assert.equal(registrableDomain('www.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('LOGIN.Example.COM:8443'), 'example.com');
});

test('apexDomainForHost 与结论二的域归属一致', () => {
  assert.equal(apexDomainForHost(BUSINESS.loginHost), BUSINESS.apex);
  assert.equal(apexDomainForHost(BUSINESS.mobileHost), BUSINESS.apex);
});

test('domainMatches：Domain 属性覆盖顶级域自身与子域，hostOnly 只精确匹配', () => {
  const apex = { domain: 'example.com' };
  assert.ok(domainMatches(apex, 'example.com'));
  assert.ok(domainMatches(apex, 'www.example.com'));
  assert.ok(domainMatches(apex, 'login.example.com'));
  assert.ok(!domainMatches(apex, 'evil.com'));
  assert.ok(!domainMatches(apex, 'notexample.com'));
  const hostOnly = { domain: 'login.example.com', hostOnly: true };
  assert.ok(domainMatches(hostOnly, 'login.example.com'));
  assert.ok(!domainMatches(hostOnly, 'www.login.example.com'));
  assert.ok(domainMatches({ domain: '.example.com' }, 'm.example.com'));
});

// ---------- 路径 ----------

test('pathMatches 按 RFC 口径处理边界与尾斜杠', () => {
  assert.ok(pathMatches('/', '/anything'));
  assert.ok(pathMatches('/api', '/api'));
  assert.ok(pathMatches('/api', '/api/'));
  assert.ok(pathMatches('/api', '/api/x'));
  assert.ok(!pathMatches('/api', '/api2'));
  assert.ok(pathMatches('/api/', '/api/x'));
  assert.ok(!pathMatches('/api/', '/api'));
  assert.ok(pathMatches('/api/auth/session', '/api/auth/session/refresh'));
  assert.ok(!pathMatches('/api/auth/session', '/api/auth'));
  assert.ok(!pathMatches('/api/auth/session', '/api/auth/session2'));
});

test('两套路径匹配实现在全部边界对上一致', () => {
  const pairs = [
    ['/', '/'], ['/', '/a'], ['/api', '/api'], ['/api', '/api/'], ['/api', '/api/x'],
    ['/api', '/api2'], ['/api/', '/api'], ['/api/', '/api/x'],
    ['/api/auth/session', '/api/auth/session'], ['/api/auth/session', '/api/auth/session/refresh'],
    ['/api/auth/session', '/api/auth'], ['/api/auth/session', '/api/auth/session2'],
    ['/account', '/account/security'], ['/account', '/accounts'],
  ];
  for (const [p, q] of pairs) assert.equal(pathMatches(p, q), referencePathMatch(p, q), `${p} vs ${q}`);
});

test('deriveBusinessRoot 从需要读 Cookie 的路由推出业务根 /', () => {
  assert.equal(deriveBusinessRoot(BUSINESS.pageRoutes), '/');
  assert.equal(deriveBusinessRoot(['/api/auth/session', '/api/auth/session/refresh']), '/api/auth/session/');
});

// ---------- SameSite 矩阵 ----------

test('SameSite：Strict 挡住跨站顶层落地，Lax 放行安全导航，None 全放', () => {
  const crossTopGet = { method: 'GET', isTopLevelNavigation: true, context: 'cross-site' };
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.STRICT, ...crossTopGet }), false);
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.LAX, ...crossTopGet }), true);
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.NONE, ...crossTopGet }), true);
});

test('SameSite：Lax 对跨站写方法与跨站子请求都不携带', () => {
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.LAX, method: 'POST', isTopLevelNavigation: true, context: 'cross-site' }), false);
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.LAX, method: 'GET', isTopLevelNavigation: false, context: 'cross-site' }), false);
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.STRICT, method: 'GET', isTopLevelNavigation: true, context: 'direct' }), true);
  assert.equal(sameSiteAllows({ sameSite: SAME_SITE.LAX, method: 'POST', context: 'same-site' }), true);
});

test('contextFromRequest 映射 Sec-Fetch-Site', () => {
  assert.equal(contextFromRequest({ secFetchSite: 'cross-site', targetHost: 'www.example.com' }), 'cross-site');
  assert.equal(contextFromRequest({ secFetchSite: 'same-site', targetHost: 'login.example.com' }), 'same-site');
  assert.equal(contextFromRequest({ secFetchSite: 'none', targetHost: 'www.example.com' }), 'direct');
  assert.equal(contextFromRequest({ pageHost: 'partner.example.net', targetHost: 'www.example.com' }), 'cross-site');
  assert.equal(contextFromRequest({ pageHost: 'mail.example.com', targetHost: 'www.example.com' }), 'same-site'); // 同为 example.com 子域
});

test('模式编码三个取值固定为 0/1/2', () => {
  assert.deepEqual(SAME_SITE_CODE, { Strict: 0, Lax: 1, None: 2 });
});

// ---------- 进入串与策略 ----------

test('进入串解析是纯函数且可还原目标', () => {
  const e1 = parseEntryString(PRIMARY_ENTRY_STRING);
  const e2 = parseEntryString(PRIMARY_ENTRY_STRING);
  assert.deepEqual(e1, e2);
  assert.equal(e1.sourceHost, BUSINESS.mailSourceHost);
  assert.equal(e1.targetHost, BUSINESS.mainHost);
  assert.equal(e1.targetPath, '/activity');
  assert.equal(e1.campaign, 'spring-2026');
  assert.throws(() => parseEntryString('not-a-entry-string'), /bad entry/);
});

test('classifyEntry 按信号与来源域判定进入方式', () => {
  assert.equal(classifyEntry({ secFetchSite: 'cross-site' }), ENTRY_KIND.EXTERNAL_LINK);
  assert.equal(classifyEntry({ secFetchSite: 'same-origin' }), ENTRY_KIND.INTERNAL_NAV);
  assert.equal(classifyEntry({ secFetchSite: 'none' }), ENTRY_KIND.DIRECT);
  assert.equal(classifyEntry({ sourceHost: 'mail.example.com', targetHost: 'www.example.com' }), ENTRY_KIND.INTERNAL_NAV);
  assert.equal(classifyEntry({ sourceHost: 'partner.example.net', targetHost: 'www.example.com' }), ENTRY_KIND.EXTERNAL_LINK);
  assert.equal(classifyEntry({}), ENTRY_KIND.DIRECT);
});

test('modeForEntry：有站外入口的产品统一 Lax；纯站内系统外部才 Lax、站内 Strict', () => {
  assert.equal(modeForEntry(ENTRY_KIND.EXTERNAL_LINK), SAME_SITE.LAX);
  assert.equal(modeForEntry(ENTRY_KIND.INTERNAL_NAV), SAME_SITE.LAX);
  assert.equal(modeForEntry(ENTRY_KIND.INTERNAL_NAV, { exposure: 'same-site-only' }), SAME_SITE.STRICT);
  assert.equal(modeForEntry(ENTRY_KIND.EXTERNAL_LINK, { exposure: 'same-site-only' }), SAME_SITE.STRICT);
});

test('交付 Cookie 属性就是三个结论的落点', () => {
  const opts = deliveredCookieOptions();
  assert.equal(opts.sameSite, 'Lax');
  assert.equal(opts.path, '/');
  assert.equal(opts.domain, 'example.com');
  assert.equal(opts.secure, true);
  assert.equal(opts.httpOnly, true);
});

test('两成误差核对以基准值为分母，边界 20% 通过、超过不通过', () => {
  assert.equal(withinTwoTenths(100, 100).within, true);
  assert.equal(withinTwoTenths(120, 100).within, true); // 恰好 +20%
  assert.equal(withinTwoTenths(121, 100).within, false); // +21%
  assert.equal(withinTwoTenths(125, 100).error, 0.25); // 不能拿较大值当分母
  assert.equal(relativeError(0, 0), 0);
  assert.equal(withinTwoTenths(1, 0).within, false);
});

// ---------- CookieJar ----------

test('CookieJar 同名同键覆盖，不同域记录并存', () => {
  const jar = new CookieJar();
  jar.set({ name: 'sid', value: 'old', domain: 'example.com', path: '/', sameSite: 'Lax' });
  assert.equal(jar.size(), 1);
  jar.set({ name: 'sid', value: 'new', domain: 'example.com', path: '/', sameSite: 'Lax' });
  assert.equal(jar.size(), 1);
  assert.equal(jar.firstValue({ url: 'https://www.example.com/a', secFetchSite: 'same-site' }, 'sid'), 'new');
  jar.set({ name: 'sid', value: 'login', domain: 'login.example.com', path: '/', sameSite: 'Lax' });
  assert.equal(jar.size(), 2);
});

test('CookieJar 更具体子域的同名 Cookie 排在最前，服务端 parse 取到它', () => {
  const jar = new CookieJar();
  jar.set({ name: 'sid', value: 'apex-main', domain: 'example.com', path: '/', sameSite: 'Lax' });
  jar.set({ name: 'sid', value: 'login-sub', domain: 'login.example.com', path: '/', sameSite: 'Lax' });
  const header = jar.cookieHeader({ url: 'https://login.example.com/account', secFetchSite: 'same-site', pageHost: 'www.example.com' });
  const parsed = parse(header);
  assert.equal(parsed.sid, 'login-sub'); // 重复键先出现优先
  const headerWww = jar.cookieHeader({ url: 'https://www.example.com/orders', secFetchSite: 'same-site' });
  assert.equal(parse(headerWww).sid, 'apex-main');
});

test('CookieJar 在跨站顶层落地时按模式决定携带', () => {
  const strictJar = new CookieJar();
  strictJar.set({ name: 'sid', value: 's', domain: 'www.example.com', path: '/', sameSite: 'Strict' });
  assert.equal(strictJar.cookieHeader({ url: 'https://www.example.com/activity', method: 'GET', isTopLevelNavigation: true, secFetchSite: 'cross-site' }), '');
  const laxJar = new CookieJar();
  laxJar.set({ name: 'sid', value: 's', domain: 'www.example.com', path: '/', sameSite: 'Lax' });
  assert.ok(laxJar.cookieHeader({ url: 'https://www.example.com/activity', method: 'GET', isTopLevelNavigation: true, secFetchSite: 'cross-site' }).includes('sid=s'));
  // Lax 跨站 POST 不携带
  assert.equal(laxJar.cookieHeader({ url: 'https://www.example.com/orders', method: 'POST', isTopLevelNavigation: false, secFetchSite: 'cross-site' }), '');
});

test('CookieJar 路径不符时不携带，Secure Cookie 在非安全传输下不携带', () => {
  const jar = new CookieJar();
  jar.set({ name: 'sid', value: 's', domain: 'example.com', path: '/api/auth/session', sameSite: 'Lax', secure: true });
  assert.equal(jar.cookieHeader({ url: 'https://www.example.com/orders', secFetchSite: 'same-site' }), '');
  assert.ok(jar.cookieHeader({ url: 'https://www.example.com/api/auth/session/refresh', secFetchSite: 'same-site' }).includes('sid=s'));
  assert.equal(jar.cookieHeader({ url: 'http://www.example.com/api/auth/session', secFetchSite: 'same-site', secure: false }), '');
});

test('CookieJar 过期记录不携带', () => {
  let t = 1000;
  const jar = new CookieJar({ now: () => t });
  jar.set({ name: 'sid', value: 's', domain: 'example.com', path: '/', sameSite: 'Lax', expiresAt: 2000 });
  assert.equal(jar.size(), 1);
  t = 2001;
  assert.equal(jar.cookieHeader({ url: 'https://www.example.com/', secFetchSite: 'same-site' }), '');
});

// ---------- 写闸门 ----------

test('authorizeWrite：读请求不保护；写请求缺令牌/跨来源拒绝；双提交+同源通过', () => {
  assert.equal(authorizeWrite({ method: 'GET', host: 'www.example.com', path: '/a', headers: {} }).required, false);
  const ok = authorizeWrite({
    method: 'POST', host: 'www.example.com', path: '/api/orders',
    headers: { cookie: 'csrf=t1; sid=s', 'x-csrf-token': 't1', origin: 'https://www.example.com' },
  });
  assert.equal(ok.allowed, true);
  const noToken = authorizeWrite({ method: 'POST', host: 'www.example.com', path: '/api/orders', headers: { cookie: 'sid=s', origin: 'https://www.example.com' } });
  assert.equal(noToken.allowed, false);
  assert.ok(noToken.reasons.includes('csrf_missing'));
  const crossOrigin = authorizeWrite({
    method: 'POST', host: 'www.example.com', path: '/api/orders',
    headers: { cookie: 'csrf=t1', 'x-csrf-token': 't1', origin: 'https://partner.example.net' },
  });
  assert.equal(crossOrigin.allowed, false);
  assert.ok(crossOrigin.reasons.some((r) => r.startsWith('origin_')));
  // 回调豁免路径不走令牌闸门
  const exempt = authorizeWrite({ method: 'POST', host: 'www.example.com', path: '/api/callbacks/pay', headers: {} }, { exemptPaths: ['/api/callbacks/pay'] });
  assert.equal(exempt.allowed, true);
  assert.equal(exempt.exempt, true);
});

// ---------- 两种存储存法 ----------

test('浏览器存储客户端按源隔离，只附加当前页面源的标识', () => {
  const storage = createBrowserStorage();
  const client = createStorageSessionClient(storage);
  client.login({ pageOrigin: 'https://login.example.com', sessionId: 'sid-1' });
  const hLogin = client.buildHeaders({ pageOrigin: 'https://login.example.com', headers: {} });
  assert.equal(hLogin['X-Session-Id'], 'sid-1');
  const hWww = client.buildHeaders({ pageOrigin: 'https://www.example.com', headers: {} });
  assert.equal(hWww['X-Session-Id'], undefined);
});

test('签名令牌：签发验签、过期、篡改、吊销、刷新', () => {
  let t = 1000;
  const auth = createTokenAuthority({ secret: 'k', now: () => t, accessTtlMs: 100, refreshTtlMs: 10000 });
  const pair = auth.issuePair('u1');
  assert.equal(auth.verify(pair.access).ok, true);
  t += 200;
  assert.equal(auth.verify(pair.access).reason, 'expired');
  assert.equal(auth.verify(pair.access.slice(0, -3) + 'abc').ok, false);
  const refreshed = auth.refresh(pair.refresh, 'u1');
  assert.equal(refreshed.ok, true);
  assert.ok(refreshed.access);
  const tok = auth.issueAccess('u1');
  assert.equal(auth.revoke(tok), true);
  assert.equal(auth.verify(tok).reason, 'revoked');
  assert.equal(auth.verify('not-a-token').reason, 'malformed');
});

test('存储可用性矩阵：签名令牌跨主机全通，浏览器存储只在登录源命中', () => {
  const m = measureStorageUsability({ now: 1700000000000 });
  assert.equal(m.total, 9);
  assert.equal(m.signedToken.accepted, 9);
  assert.equal(m.signedToken.usability, 1);
  assert.equal(m.browserStorage.accepted, 3);
  assert.ok(Math.abs(m.browserStorage.usability - 1 / 3) < 1e-9);
});

test('排序把两个指标都计入，默认权重下签名令牌第一且等于 choose 结果', () => {
  const m = measureStorageUsability();
  const rank = rankStorageOptions(m);
  assert.equal(rank.ranked[0].option, 'signedToken');
  assert.ok(rank.ranked[0].score > rank.ranked[1].score);
  const choice = chooseStorageOption(m);
  assert.equal(choice.chosen, choice.ranking[0].option);
  assert.equal(choice.chosen, 'signedToken');
  // 成本模型两条路线的条目数与总人时
  assert.ok(costHours('browserStorage') === STORAGE_COST_ITEMS.browserStorage.reduce((s, i) => s + i.hours, 0));
  assert.equal(costHours('browserStorage'), 19);
  assert.equal(costHours('signedToken'), 32);
  const sens = storageSensitivity(m);
  assert.equal(sens.bandStable, true);
  assert.equal(sens.costShockWinner, 'signedToken');
});

// ---------- 端到端事故仿真 ----------

test('fixed 剖面：跨站进入全程同一 u1 会话，不造新 Cookie、不覆盖', () => {
  const run = runProfile('fixed');
  assert.equal(run.counters.mints, 0);
  assert.equal(run.counters.overwrites, 0);
  assert.ok(run.trace.every((e) => e.user === 'u1'));
  const sids = new Set(run.trace.map((e) => e.sidParsed).filter(Boolean));
  assert.equal(sids.size, 1);
  assert.equal(run.trace[7].writeAccepted, true); // E8 合法写闸门通过
});

test('strict 剖面复现首因：外部落地不带 Cookie，服务端发新值顶掉老 Cookie，老会话仍在', () => {
  const run = runProfile('strict');
  const e1 = run.trace[0];
  assert.equal(e1.user, null);
  assert.ok(e1.minted);
  assert.equal(e1.overwrote, run.seedSids.primary);
  assert.equal(run.counters.overwrites, 1);
  assert.ok(run.u1SessionsAlive >= 1); // 服务端老会话没过期、没被删
});

test('domainSplit 剖面复现域分裂：www 与 login 页面解析到不同 sid；fixed 统一为一个', () => {
  const split = runProfile('domainSplit');
  const wwwStage = split.trace.find((e) => e.id === 'E3-switch-orders');
  const loginStage = split.trace.find((e) => e.id === 'E5-login-subdomain-page');
  assert.equal(wwwStage.sidParsed, split.seedSids.main);
  assert.equal(loginStage.sidParsed, split.seedSids.login);
  assert.notEqual(wwwStage.sidParsed, loginStage.sidParsed);
  const fixed = runProfile('fixed');
  const fixedSids = new Set(fixed.trace.map((e) => e.sidParsed).filter(Boolean));
  assert.equal(fixedSids.size, 1);
});

test('pathBug 剖面复现路径错误：页面路由带不上会话 Cookie', () => {
  const run = runProfile('pathBug');
  for (const id of ['E1-email-landing', 'E3-switch-orders', 'E4-switch-account', 'E7-mobile-home']) {
    const e = run.trace.find((x) => x.id === id);
    assert.equal(e.sidParsed, null, `${id} 不应携带 Path=/api/auth/session 的 Cookie`);
  }
  // 接口路径自身及其子路径才带得上
  const jarCheck = new CookieJar();
  jarCheck.set({ name: 'sid', value: 'x', domain: 'example.com', path: BUSINESS.writerApiPath, sameSite: 'Lax' });
  assert.ok(jarCheck.cookieHeader({ url: `https://www.example.com${BUSINESS.writerApiPath}`, secFetchSite: 'same-site' }).includes('sid=x'));
  assert.ok(jarCheck.cookieHeader({ url: `https://www.example.com${BUSINESS.writerApiPath}/refresh`, secFetchSite: 'same-site' }).includes('sid=x'));
});

test('legacyAll 叠加剖面同时呈现三类症状', () => {
  const run = runProfile('legacyAll');
  assert.equal(run.trace[0].user, null); // Strict 挡住外部落地
  const loginStage = run.trace.find((e) => e.id === 'E5-login-subdomain-page');
  assert.equal(loginStage.user, 'u1'); // 子域那份 Path=/ 的 Cookie 仍在登录服务上生效
  assert.ok(run.counters.mints >= 1);
});

test('同一串跨站进入重放两次得到相同轨迹哈希与登录状态', () => {
  const r = replaySameEntryTwice();
  assert.equal(r.independent.equal, true);
  assert.equal(r.independent.hashA, r.independent.hashB);
  assert.equal(r.sameWorld.equal, true);
  assert.equal(r.sameWorld.countersAfterSecond.mints, 0);
  const states = r.fixedTrace.map((e) => e.user);
  assert.ok(states.every((u) => u === 'u1'));
  assert.equal(stableHash(states), stableHash(states));
});

test('模式矩阵引擎与规格表 18 个判定全部一致，Lax 违反数为 0', () => {
  const m = modeMatrixCheck();
  assert.equal(m.specAgrees, true);
  // Strict 漏了跨站落地读（1）；None 放过跨站写与跨站子请求（2）；Lax 零违反。
  assert.deepEqual(m.requirementViolations, { Strict: 1, Lax: 0, None: 2 });
  assert.equal(m.landingRate, 1);
  assert.equal(m.crossWriteLeakLax, 0);
  assert.equal(m.crossWriteLeakNone, 1);
});

test('域结论核算：推导全对、覆盖 5/5、分裂 2 个身份、子域严格分开方案隔离', () => {
  const d = domainConclusionCheck();
  assert.equal(d.apexMatchRate, 1);
  assert.equal(d.covered, 5);
  assert.equal(d.fixedDistinctSids, 1);
  assert.equal(d.splitDistinctSids, 2);
  assert.equal(d.separateSubdomain.isolated, true);
  assert.equal(d.consistencyTolerance.within, true);
});

test('路径结论核算：根覆盖 15/15，缺陷路径覆盖 0，匹配器零分歧', () => {
  const p = pathConclusionCheck();
  assert.equal(p.rootCovered, BUSINESS.pageRoutes.length);
  assert.equal(p.buggyCovered, 0);
  assert.equal(p.matcherMismatches, 0);
  assert.equal(p.derivedRoot, '/');
  assert.equal(p.rootTolerance.within, true);
});

test('写闸门与令牌机制自检全部为真', () => {
  assert.deepEqual(writeGateCheck(), {
    validAllowed: true,
    missingTokenDenied: true,
    missingReasons: ['csrf_missing'],
    crossOriginDenied: true,
    crossReasons: ['origin_cross_origin'],
    readNotProtected: true,
  });
  const t = tokenMechanicsCheck();
  assert.equal(t.expiryReason, 'expired');
  for (const k of ['validOk', 'expiredRejected', 'tamperRejected', 'refreshOk', 'revokeWorks']) {
    assert.equal(t[k], true, `${k} 应为 true，实际 ${JSON.stringify(t)}`);
  }
});

test('buildConclusions 给出三个可核对结论、选型与全量不变量', () => {
  const c = buildConclusions();
  assert.equal(c.entryString, PRIMARY_ENTRY_STRING);
  const [m, d, p] = c.conclusions;
  assert.equal(m.key, 'sameSiteMode');
  assert.equal(m.answer, 'Lax');
  assert.equal(m.number, 1);
  assert.equal(d.key, 'domainScope');
  assert.equal(d.answer.includes('example.com'), true);
  assert.equal(d.number, 1);
  assert.equal(p.key, 'cookiePath');
  assert.equal(p.answer, '/（业务根 Path=/）');
  assert.equal(p.number, 0);
  assert.equal(c.storageComparison.chosen, 'signedToken');
  assert.ok(c.invariants.length >= 15);
  assert.ok(c.allInvariantsOk, c.invariants.filter((i) => !i.ok).map((i) => `${i.id}: ${i.detail}`).join('; '));
  for (const rec of c.toleranceRecords) assert.equal(rec.within, true, `${rec.conclusion}/${rec.metric} 超差`);
});

test('runVerification 返回 ok 且不变量全过', () => {
  const r = runVerification();
  assert.equal(r.ok, true);
  assert.ok(r.conclusions.invariants.every((i) => i.ok));
});
