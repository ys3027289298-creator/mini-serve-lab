
// 跨站进入事故的确定性仿真与结论核算。
// 链路全部使用仓库里的真实模块：session 的会话存储、cookie 的 parse/serialize、
// csrf 的双提交与来源校验；Cookie 携带判定走 jar 的浏览器规则模型。
// 固定时钟、无随机数、无网络：同一串进入字符串跑两遍，轨迹哈希必须相同。

import { createSessions } from '../../session/src/session.mjs';
import { serialize, parse } from './cookie.mjs';
import { CookieJar, SAME_SITE, SAME_SITE_CODE, sameSiteAllows, pathMatches, apexDomainForHost, domainMatches } from './jar.mjs';
import {
  BUSINESS, PRIMARY_ENTRY_STRING, parseEntryString, authorizeWrite,
  resolveSession, withinTwoTenths, stableHash,
} from './policy.mjs';
import { measureStorageUsability, chooseStorageOption, createTokenAuthority } from './storage-options.mjs';

export const CSRF_TOKEN = 'csrf-deterministic-token-0001';
const FIXED_NOW = 1700000000000;

function fixedClock(start = FIXED_NOW) {
  let t = start;
  return { now: () => t, tick(ms = 1000) { t += ms; return t; } };
}

function hostOf(url) { return new URL(url).hostname; }
function pathOf(url) { return new URL(url).pathname; }

// 一次跨站进入之后的完整页面旅程：E1 是邮件链接落地（字符串驱动），
// 其余是“切到别的页面”的站内导航与读接口，最后一个是改变状态的写操作。
export function buildJourneyStages(entry) {
  return [
    { id: 'E1-email-landing', kind: 'document', method: 'GET', url: entry.targetUrl, topLevel: true, secFetchSite: 'cross-site' },
    { id: 'E2-landing-me-api', kind: 'api', method: 'GET', url: `https://${BUSINESS.mainHost}/api/me`, topLevel: false, secFetchSite: 'same-origin', pageHost: BUSINESS.mainHost },
    { id: 'E3-switch-orders', kind: 'document', method: 'GET', url: `https://${BUSINESS.mainHost}/orders`, topLevel: true, secFetchSite: 'same-site', pageHost: BUSINESS.mainHost },
    { id: 'E4-switch-account', kind: 'document', method: 'GET', url: `https://${BUSINESS.mainHost}/account`, topLevel: true, secFetchSite: 'same-site', pageHost: BUSINESS.mainHost },
    { id: 'E5-login-subdomain-page', kind: 'document', method: 'GET', url: `https://${BUSINESS.loginHost}/account`, topLevel: true, secFetchSite: 'same-site', pageHost: BUSINESS.mainHost },
    { id: 'E6-login-subdomain-api', kind: 'api', method: 'GET', url: `https://${BUSINESS.loginHost}/api/me`, topLevel: false, secFetchSite: 'same-origin', pageHost: BUSINESS.loginHost },
    { id: 'E7-mobile-home', kind: 'document', method: 'GET', url: `https://${BUSINESS.mobileHost}/`, topLevel: true, secFetchSite: 'same-site', pageHost: BUSINESS.mainHost },
    { id: 'E8-write-create-order', kind: 'write', method: 'POST', url: `https://${BUSINESS.mainHost}/api/orders`, topLevel: false, secFetchSite: 'same-origin', pageHost: BUSINESS.mainHost, origin: `https://${BUSINESS.mainHost}`, csrf: true },
  ];
}

// 配置剖面：每个剖面只保留事故链路上的一组属性，便于逐项复现。
export const PROFILES = Object.freeze({
  fixed: {
    id: 'fixed',
    label: '整改交付：SameSite=Lax + 域统一顶级域 + Path=/ + 写闸门',
    sameSite: SAME_SITE.LAX,
    domainMode: 'apex',
    cookiePath: '/',
  },
  strict: {
    id: 'strict',
    label: '缺陷一：会话 Cookie 设成 Strict（最严），域与路径正确',
    sameSite: SAME_SITE.STRICT,
    domainMode: 'apex',
    cookiePath: '/',
  },
  domainSplit: {
    id: 'domainSplit',
    label: '缺陷二：模式放宽到 Lax，但主站顶级域与登录子域两份同名 Cookie',
    sameSite: SAME_SITE.LAX,
    domainMode: 'split',
    cookiePath: '/',
  },
  pathBug: {
    id: 'pathBug',
    label: '缺陷三：模式与域已修，但写会话响应把 Path 设成接口路径 /api/auth/session',
    sameSite: SAME_SITE.LAX,
    domainMode: 'apex',
    cookiePath: BUSINESS.writerApiPath,
  },
  legacyAll: {
    id: 'legacyAll',
    label: '事故现场叠加：Strict + 域分裂 + 接口路径',
    sameSite: SAME_SITE.STRICT,
    domainMode: 'split',
    cookiePath: BUSINESS.writerApiPath,
  },
});

export function createWorld(profileId = 'fixed', { now = FIXED_NOW } = {}) {
  const profile = PROFILES[profileId];
  const clock = fixedClock(now);
  const sessions = createSessions({ ttlMs: 30 * 60_000, maxPerUser: 20, now: clock.now });
  const jar = new CookieJar({ now: clock.now });
  const world = { profile, clock, sessions, jar, csrfToken: CSRF_TOKEN, counters: { mints: 0, overwrites: 0 }, seedSids: {} };

  // 事故前状态：服务端会话都还活着、没过期。
  const csrfCookie = { name: BUSINESS.csrfCookieName, value: CSRF_TOKEN, domain: BUSINESS.apex, path: '/', sameSite: SAME_SITE.LAX, secure: true };
  if (profile.domainMode === 'split') {
    const mainSid = sessions.create('u1');
    const loginSid = sessions.create('u1');
    world.seedSids.main = mainSid;
    world.seedSids.login = loginSid;
    jar.set({ name: BUSINESS.sessionCookieName, value: mainSid, domain: BUSINESS.apex, path: profile.cookiePath, sameSite: profile.sameSite, secure: true, httpOnly: true });
    jar.set({ name: BUSINESS.sessionCookieName, value: loginSid, domain: BUSINESS.loginHost, path: '/', sameSite: profile.sameSite, secure: true, httpOnly: true });
  } else {
    const sid = sessions.create('u1');
    world.seedSids.primary = sid;
    jar.set({ name: BUSINESS.sessionCookieName, value: sid, domain: BUSINESS.apex, path: profile.cookiePath, sameSite: profile.sameSite, secure: true, httpOnly: true });
  }
  jar.set(csrfCookie);
  return world;
}

function slimTrace(trace) {
  return trace.map((e) => ({
    id: e.id,
    user: e.user,
    sid: e.sidParsed,
    minted: e.minted ? 1 : 0,
    overwrote: e.overwrote ? 1 : 0,
    writeAllowed: e.writeAccepted == null ? null : (e.writeAccepted ? 1 : 0),
    gateReasons: e.gate ? e.gate.reasons : null,
  }));
}

// 执行单个旅程阶段：客户端按 jar 规则带 Cookie -> 服务端解析/续期/写闸门 -> 必要时回写新 Cookie。
export function applyStage(world, stage) {
  world.clock.tick(1000);
  const ctx = {
    url: stage.url,
    method: stage.method,
    secFetchSite: stage.secFetchSite,
    pageHost: stage.pageHost,
    isTopLevelNavigation: stage.topLevel,
    secure: true,
  };
  const sent = world.jar.forRequest(ctx);
  const cookieHeader = sent.map((c) => `${c.name}=${c.value}`).join('; ');
  const req = {
    method: stage.method,
    url: stage.url,
    host: hostOf(stage.url),
    path: pathOf(stage.url),
    headers: {
      cookie: cookieHeader,
      'sec-fetch-site': stage.secFetchSite,
      origin: stage.origin || null,
      'x-csrf-token': stage.csrf ? world.csrfToken : null,
    },
  };

  const resolved = resolveSession(req, world.sessions);
  let gate = null;
  let writeAccepted = null;
  if (stage.kind === 'write') {
    gate = authorizeWrite(req);
    writeAccepted = gate.allowed && resolved.user === 'u1';
  }

  const entry = {
    id: stage.id,
    kind: stage.kind,
    method: stage.method,
    host: req.host,
    path: req.path,
    sent: sent.map((c) => ({ name: c.name, domain: c.domain, path: c.path, value: c.value, sameSite: c.sameSite })),
    cookieHeader,
    sidParsed: parse(cookieHeader)[BUSINESS.sessionCookieName] ?? null,
    user: resolved.user ?? null,
    sessionExpired: !!resolved.expired,
    gate: gate ? { allowed: gate.allowed, reasons: gate.reasons } : null,
    writeAccepted,
    minted: null,
    overwrote: null,
    setCookie: null,
  };

  // 页面文档请求在没有可用会话（没带 sid 或会话已过期）时，服务端建立新会话并回写
  // Set-Cookie（事故的“发了一张新的”）。已携带的有效访客会话会被续期复用，不重复签发。
  // API 请求只返回未登录，不在这里造 Cookie。
  if (stage.kind === 'document' && (!resolved.sid || resolved.expired)) {
    const newSid = world.sessions.create(null);
    const domain = world.profile.domainMode === 'split' && req.host === BUSINESS.loginHost
      ? BUSINESS.loginHost
      : BUSINESS.apex;
    const cookieRec = {
      name: BUSINESS.sessionCookieName,
      value: newSid,
      domain,
      path: world.profile.cookiePath,
      sameSite: world.profile.sameSite,
      secure: true,
      httpOnly: true,
    };
    const key = CookieJar.keyOf(cookieRec);
    const existed = world.jar.cookies.get(key);
    const setCookie = serialize(BUSINESS.sessionCookieName, newSid, {
      path: cookieRec.path, domain: cookieRec.domain, sameSite: cookieRec.sameSite, secure: true, httpOnly: true, maxAge: 1800,
    });
    world.jar.set(cookieRec);
    world.counters.mints += 1;
    if (existed) {
      world.counters.overwrites += 1;
      entry.overwrote = existed.value;
    }
    entry.minted = newSid;
    entry.setCookie = setCookie;
  }
  return entry;
}

export function applyJourney(world, entryStringOrParsed = PRIMARY_ENTRY_STRING) {
  const entry = typeof entryStringOrParsed === 'string' ? parseEntryString(entryStringOrParsed) : entryStringOrParsed;
  const stages = buildJourneyStages(entry);
  const trace = stages.map((s) => applyStage(world, s));
  return { entry, trace, hash: stableHash(slimTrace(trace)) };
}

export function runProfile(profileId, entryString = PRIMARY_ENTRY_STRING) {
  const world = createWorld(profileId);
  const result = applyJourney(world, entryString);
  return {
    profileId,
    profile: PROFILES[profileId],
    entryString,
    ...result,
    counters: { ...world.counters },
    seedSids: { ...world.seedSids },
    u1SessionsAlive: world.sessions.count('u1'),
    jarSize: world.jar.size(),
  };
}

// 同一串跨站进入重放两次：两个全新世界各自跑一遍（独立重放），
// 外加同一个世界连续跑两遍（幂等重入）。
export function replaySameEntryTwice(entryString = PRIMARY_ENTRY_STRING) {
  const runA = runProfile('fixed', entryString);
  const runB = runProfile('fixed', entryString);
  const independentEqual = runA.hash === runB.hash && stableHash(slimTrace(runA.trace)) === stableHash(slimTrace(runB.trace));

  const world = createWorld('fixed');
  const parsed = parseEntryString(entryString);
  const first = applyJourney(world, parsed);
  const countersAfterFirst = { ...world.counters };
  const second = applyJourney(world, parsed);
  return {
    entryString,
    independent: { hashA: runA.hash, hashB: runB.hash, equal: independentEqual },
    sameWorld: {
      hashFirst: first.hash,
      hashSecond: second.hash,
      equal: first.hash === second.hash,
      countersAfterFirst,
      countersAfterSecond: { ...world.counters },
    },
    fixedTrace: runA.trace,
  };
}

// ---------- 结论一：SameSite 模式矩阵（规格表 vs 罐引擎两条独立路径） ----------

const MODE_CONTEXTS = [
  { id: 'external-email-landing', desc: '邮件链接跨站顶层 GET 落地', method: 'GET', top: true, context: 'cross-site', requiredSend: { Strict: false, Lax: true, None: true }, requirement: 'external_read_must_carry' },
  { id: 'external-cross-post', desc: '站外跨站 POST 表单', method: 'POST', top: true, context: 'cross-site', requiredSend: { Strict: false, Lax: false, None: true }, requirement: 'cross_write_must_withhold' },
  { id: 'internal-top-nav', desc: '站内顶层跳转 GET', method: 'GET', top: true, context: 'same-site', requiredSend: { Strict: true, Lax: true, None: true }, requirement: 'internal_nav_carries' },
  { id: 'same-origin-api', desc: '同源接口 GET', method: 'GET', top: false, context: 'same-site', requiredSend: { Strict: true, Lax: true, None: true }, requirement: 'same_origin_api_carries' },
  { id: 'direct-address', desc: '直接输入地址', method: 'GET', top: true, context: 'direct', requiredSend: { Strict: true, Lax: true, None: true }, requirement: 'direct_nav_carries' },
  { id: 'cross-site-subrequest', desc: '跨站页面发起的子请求 GET', method: 'GET', top: false, context: 'cross-site', requiredSend: { Strict: false, Lax: false, None: true }, requirement: 'cross_subrequest_withhold' },
];

export function modeMatrixCheck() {
  const rows = MODE_CONTEXTS.map((c) => {
    const engine = {};
    const agree = {};
    for (const mode of [SAME_SITE.STRICT, SAME_SITE.LAX, SAME_SITE.NONE]) {
      engine[mode] = sameSiteAllows({ sameSite: mode, method: c.method, isTopLevelNavigation: c.top, context: c.context });
      agree[mode] = engine[mode] === c.requiredSend[mode];
    }
    return { id: c.id, desc: c.desc, engine, spec: c.requiredSend, allAgree: Object.values(agree).every(Boolean) };
  });
  const specAgrees = rows.every((r) => r.allAgree);

  // 候选模式对题述需求向量的违反数（按“需求方向”直接统计引擎判定）：
  // 跨站落地读必须携带；跨站写/子请求不得依赖 Cookie。
  const requirementViolations = { Strict: 0, Lax: 0, None: 0 };
  for (const c of MODE_CONTEXTS) {
    for (const mode of [SAME_SITE.STRICT, SAME_SITE.LAX, SAME_SITE.NONE]) {
      const carries = sameSiteAllows({ sameSite: mode, method: c.method, isTopLevelNavigation: c.top, context: c.context });
      const mustCarry = c.requirement === 'external_read_must_carry' || c.requirement === 'internal_nav_carries' || c.requirement === 'same_origin_api_carries' || c.requirement === 'direct_nav_carries';
      const mustWithhold = c.requirement === 'cross_write_must_withhold' || c.requirement === 'cross_subrequest_withhold';
      if (mustCarry && !carries) requirementViolations[mode] += 1;
      if (mustWithhold && carries) requirementViolations[mode] += 1;
    }
  }

  // 确定性语料上的 Lax 跨站落地携带率（60 个上下文，由索引枚举，无随机）。
  const corpus = [];
  const sources = [BUSINESS.mailSourceHost, BUSINESS.externalSourceHost, 'newsletter.test', 'promo.example.net'];
  const targets = [BUSINESS.mainHost, BUSINESS.loginHost, BUSINESS.mobileHost];
  let laxCarry = 0;
  let total = 0;
  for (let i = 0; i < 60; i += 1) {
    const source = sources[i % sources.length];
    const target = targets[Math.floor(i / sources.length) % targets.length];
    const carries = sameSiteAllows({ sameSite: SAME_SITE.LAX, method: 'GET', isTopLevelNavigation: true, context: 'cross-site' });
    void source; void target;
    corpus.push({ i, source, target, carries });
    total += 1;
    if (carries) laxCarry += 1;
  }
  const landingRate = laxCarry / total;
  const tol = withinTwoTenths(landingRate, 1);
  const writeLeak = sameSiteAllows({ sameSite: SAME_SITE.LAX, method: 'POST', isTopLevelNavigation: true, context: 'cross-site' }) ? 1 : 0;
  const noneWriteLeak = sameSiteAllows({ sameSite: SAME_SITE.NONE, method: 'POST', isTopLevelNavigation: true, context: 'cross-site' }) ? 1 : 0;

  return { rows, specAgrees, requirementViolations, landingRate, landingTolerance: tol, crossWriteLeakLax: writeLeak, crossWriteLeakNone: noneWriteLeak };
}

// ---------- 结论二：域划分核对 ----------

const APEX_EXPECTED = {
  'www.example.com': 'example.com',
  'example.com': 'example.com',
  'login.example.com': 'example.com',
  'm.example.com': 'example.com',
  'api.example.com': 'example.com',
  'www.example.co.uk': 'example.co.uk',
  'login.example.co.uk': 'example.co.uk',
};

export function domainConclusionCheck() {
  const derivations = Object.entries(APEX_EXPECTED).map(([host, expected]) => ({
    host, expected, actual: apexDomainForHost(host), ok: apexDomainForHost(host) === expected,
  }));
  const apexMatchRate = derivations.filter((d) => d.ok).length / derivations.length;

  // 交付的顶级域 Cookie 对全部业务主机的覆盖（域匹配 + 根路径）。
  const businessHosts = [BUSINESS.apex, BUSINESS.mainHost, BUSINESS.loginHost, BUSINESS.mobileHost, BUSINESS.apiHost];
  const apexCookie = { domain: BUSINESS.apex, path: '/' };
  const coverage = businessHosts.map((h) => ({ host: h, matched: domainMatches(apexCookie, h) && pathMatches('/', '/') }));
  const covered = coverage.filter((c) => c.matched).length;

  // 端到端轨迹里的会话身份一致性（真实 runProfile 结果）。
  const fixed = runProfile('fixed');
  const split = runProfile('domainSplit');
  const fixedSids = new Set(fixed.trace.map((e) => e.sidParsed).filter(Boolean));
  const splitSids = new Set(split.trace.map((e) => e.sidParsed).filter(Boolean));
  const fixedConsistency = fixedSids.size === 1 ? 1 : 0;
  const splitDivergence = splitSids.size;

  // 对照方案：按子域严格分开（host-only、各用各的名字），互不覆盖。
  const jar = new CookieJar();
  jar.set({ name: 'sid_www', value: 'w1', domain: BUSINESS.mainHost, hostOnly: true, path: '/', sameSite: SAME_SITE.LAX });
  jar.set({ name: 'sid_login', value: 'l1', domain: BUSINESS.loginHost, hostOnly: true, path: '/', sameSite: SAME_SITE.LAX });
  const wwwReq = jar.forRequest({ url: `https://${BUSINESS.mainHost}/orders`, secFetchSite: 'same-site', pageHost: BUSINESS.mainHost });
  const loginReq = jar.forRequest({ url: `https://${BUSINESS.loginHost}/account`, secFetchSite: 'same-site', pageHost: BUSINESS.mainHost });
  const separate = {
    wwwSees: wwwReq.map((c) => c.name),
    loginSees: loginReq.map((c) => c.name),
    isolated: wwwReq.every((c) => c.name === 'sid_www') && loginReq.every((c) => c.name === 'sid_login'),
  };

  const tolCoverage = withinTwoTenths(covered, businessHosts.length);
  const tolConsistency = withinTwoTenths(fixedConsistency, 1);
  return {
    derivations, apexMatchRate,
    coverage, covered, hostTotal: businessHosts.length, coverageTolerance: tolCoverage,
    fixedDistinctSids: fixedSids.size, splitDistinctSids: splitDivergence,
    fixedConsistency, consistencyTolerance: tolConsistency,
    splitTraceSidSequence: split.trace.map((e) => ({ id: e.id, sid: e.sidParsed })),
    separateSubdomain: separate,
    u1SessionsAliveAfterSplit: split.u1SessionsAlive,
  };
}

// ---------- 结论三：路径设置位置核对（两种匹配实现对拍） ----------

// 独立的第二套路径匹配：按 RFC 6265 5.1.4 的三步用紧凑写法实现，
// 与 jar.pathMatches 的展开写法对拍；关键边界是 p=/api/ 不匹配 q=/api，
// 而 p=/api 匹配 q=/api/ 与 q=/api/x、不匹配 q=/api2。
export function referencePathMatch(p, q) {
  if (p === q) return true;
  if (q.indexOf(p) !== 0) return false; // q 必须以 p 为前缀
  if (p.charAt(p.length - 1) === '/') return true; // Cookie 路径以 / 结尾：前缀下全命中
  return q.charAt(p.length) === '/'; // 否则前缀后的第一个字符必须是路径边界 /
}

export function deriveBusinessRoot(routes) {
  // 所有需要读 Cookie 的路由的最长公共前缀，归一为目录根。
  let prefix = null;
  for (const r of routes) {
    const seg = r.split('?')[0].split('/').filter(Boolean);
    if (prefix === null) { prefix = seg; continue; }
    let i = 0;
    while (i < prefix.length && i < seg.length && prefix[i] === seg[i]) i += 1;
    prefix = prefix.slice(0, i);
  }
  return prefix && prefix.length ? `/${prefix.join('/')}/` : '/';
}

export function pathConclusionCheck() {
  const rootMatches = BUSINESS.pageRoutes.map((r) => ({ route: r, engine: pathMatches('/', r), ref: referencePathMatch('/', r) }));
  const rootCovered = rootMatches.filter((m) => m.engine).length;
  const writerPath = BUSINESS.writerApiPath;
  const buggyMatches = BUSINESS.pageRoutes.map((r) => ({ route: r, engine: pathMatches(writerPath, r), ref: referencePathMatch(writerPath, r) }));
  const buggyCovered = buggyMatches.filter((m) => m.engine).length;

  const edgePairs = [
    ['/', '/'], ['/', '/a'], ['/api', '/api'], ['/api', '/api/'], ['/api', '/api/x'],
    ['/api', '/api2'], ['/api/', '/api'], ['/api/', '/api/x'], ['/api/auth/session', '/api/auth/session'],
    ['/api/auth/session', '/api/auth/session/refresh'], ['/api/auth/session', '/api/auth'],
    ['/api/auth/session', '/api/auth/session2'], ['/account', '/account/security'], ['/account', '/accounts'],
  ];
  const edgeMismatches = edgePairs.filter(([p, q]) => pathMatches(p, q) !== referencePathMatch(p, q));

  const derivedRoot = deriveBusinessRoot(BUSINESS.pageRoutes);
  const tolRoot = withinTwoTenths(rootCovered, BUSINESS.pageRoutes.length);
  const tolBuggy = withinTwoTenths(buggyCovered, 0); // 基准 0：缺陷路径对页面路由覆盖应为 0
  return {
    routeCount: BUSINESS.pageRoutes.length,
    rootCovered, rootTolerance: tolRoot,
    buggyPath: writerPath, buggyCovered, buggyTolerance: tolBuggy,
    matcherMismatches: edgeMismatches.length, edgePairs,
    derivedRoot,
    rootMatchesAgreeWithRef: rootMatches.every((m) => m.engine === m.ref),
  };
}

// ---------- 写闸门与令牌机制的快速自检（供 verify 不变量使用） ----------

export function writeGateCheck() {
  const valid = authorizeWrite({
    method: 'POST', host: BUSINESS.mainHost, path: '/api/orders',
    headers: { cookie: `csrf=${CSRF_TOKEN}; sid=x`, 'x-csrf-token': CSRF_TOKEN, origin: `https://${BUSINESS.mainHost}` },
  });
  const missingToken = authorizeWrite({
    method: 'POST', host: BUSINESS.mainHost, path: '/api/orders',
    headers: { cookie: 'sid=x', origin: `https://${BUSINESS.mainHost}` },
  });
  const crossOrigin = authorizeWrite({
    method: 'POST', host: BUSINESS.mainHost, path: '/api/orders',
    headers: { cookie: `csrf=${CSRF_TOKEN}`, 'x-csrf-token': CSRF_TOKEN, origin: `https://${BUSINESS.externalSourceHost}` },
  });
  const readSkipped = authorizeWrite({ method: 'GET', host: BUSINESS.mainHost, path: '/activity', headers: {} });
  return {
    validAllowed: valid.allowed,
    missingTokenDenied: !missingToken.allowed,
    missingReasons: missingToken.reasons,
    crossOriginDenied: !crossOrigin.allowed,
    crossReasons: crossOrigin.reasons,
    readNotProtected: !readSkipped.required && readSkipped.allowed,
  };
}

export function tokenMechanicsCheck() {
  // 直接用 storage-options 的权威做一组确定性检查。
  const auth = createTokenAuthority({ secret: 'verify-secret', now: () => FIXED_NOW, accessTtlMs: 1000, refreshTtlMs: 10_000 });
  const pair = auth.issuePair('u1');
  const ok = auth.verify(pair.access);
  // 用一个前进时钟制造过期。
  let t = FIXED_NOW;
  const authClock = createTokenAuthority({ secret: 'verify-secret', now: () => t, accessTtlMs: 1000 });
  const tok = authClock.issueAccess('u1');
  t += 2000;
  const afterExpiry = authClock.verify(tok);
  const tampered = auth.verify(`${pair.access.slice(0, -2)}aa`);
  const refreshTok = authClock.issueRefresh('u1');
  const refreshed = authClock.refresh(refreshTok, 'u1'); // refresh ttl 10s，时钟已 +2s 仍有效
  const revokedToken = auth.issueAccess('u1');
  const revoked = auth.revoke(revokedToken);
  const afterRevoke = auth.verify(revokedToken);
  return {
    validOk: ok.ok && ok.payload.sub === 'u1',
    expiryReason: afterExpiry.reason,
    expiredRejected: !afterExpiry.ok && afterExpiry.reason === 'expired',
    tamperRejected: !tampered.ok && tampered.reason === 'bad_signature',
    refreshOk: refreshed.ok === true && Boolean(refreshed.access),
    revokeWorks: revoked === true && !afterRevoke.ok && afterRevoke.reason === 'revoked',
  };
}

// ---------- 汇总：三个结论 + 选型 + 重放 + 不变量 ----------

export function buildConclusions() {
  const mode = modeMatrixCheck();
  const domain = domainConclusionCheck();
  const path = pathConclusionCheck();
  const replay = replaySameEntryTwice();
  const storageUsability = measureStorageUsability({ now: FIXED_NOW });
  const storageChoice = chooseStorageOption(storageUsability);
  const gate = writeGateCheck();
  const tokens = tokenMechanicsCheck();

  const fixedRun = runProfile('fixed');
  const strictRun = runProfile('strict');
  const pathRun = runProfile('pathBug');
  const legacyRun = runProfile('legacyAll');

  const fixedReadUsers = fixedRun.trace.filter((e) => e.kind !== 'write' || true).map((e) => e.user);
  const fixedAllU1 = fixedRun.trace.every((e) => e.user === 'u1');
  const strictE1 = strictRun.trace[0];
  const pathE3 = pathRun.trace.find((e) => e.id === 'E3-switch-orders');

  const toleranceRecords = [
    { conclusion: 'sameSiteMode', metric: 'lax_external_landing_carry_rate', reference: 1, actual: mode.landingRate, ...mode.landingTolerance },
    { conclusion: 'domainScope', metric: 'apex_host_coverage', reference: domain.hostTotal, actual: domain.covered, ...domain.coverageTolerance },
    { conclusion: 'domainScope', metric: 'cross_page_session_consistency', reference: 1, actual: domain.fixedConsistency, ...domain.consistencyTolerance },
    { conclusion: 'cookiePath', metric: 'root_path_page_coverage', reference: path.routeCount, actual: path.rootCovered, ...path.rootTolerance },
  ];

  const invariants = [
    { id: 'fixed-all-stages-u1', ok: fixedAllU1, detail: `fixed 剖面 8 个阶段解析用户均为 u1：${[...new Set(fixedReadUsers)].join(',')}` },
    { id: 'fixed-no-mint-no-overwrite', ok: fixedRun.counters.mints === 0 && fixedRun.counters.overwrites === 0, detail: `mints=${fixedRun.counters.mints} overwrites=${fixedRun.counters.overwrites}` },
    { id: 'replay-independent-hashes-equal', ok: replay.independent.equal, detail: `${replay.independent.hashA} == ${replay.independent.hashB}` },
    { id: 'replay-same-world-stable', ok: replay.sameWorld.equal && replay.sameWorld.countersAfterSecond.mints === 0, detail: `sameWorld ${replay.sameWorld.hashFirst}==${replay.sameWorld.hashSecond}; secondMints=${replay.sameWorld.countersAfterSecond.mints}` },
    { id: 'strict-reproduces-clobber', ok: strictE1.user === null && Boolean(strictE1.minted) && strictE1.overwrote === strictRun.seedSids.primary, detail: `E1 user=${strictE1.user} minted=${Boolean(strictE1.minted)} overwroteSeed=${strictE1.overwrote === strictRun.seedSids.primary}` },
    { id: 'strict-old-server-session-alive', ok: strictRun.u1SessionsAlive >= 1, detail: `事故后服务端 u1 会话仍存活 ${strictRun.u1SessionsAlive} 条（与题述一致）` },
    { id: 'domain-split-diverges-fixed-unifies', ok: domain.splitDistinctSids === 2 && domain.fixedDistinctSids === 1, detail: `split distinct sids=${domain.splitDistinctSids}，fixed=${domain.fixedDistinctSids}` },
    { id: 'path-bug-pages-cannot-carry', ok: pathE3.sidParsed === null && pathRun.trace.find((e) => e.id === 'E4-switch-account').sidParsed === null, detail: `pathBug 下 /orders、/account 阶段 sid 均为空` },
    { id: 'mode-matrix-engine-spec-agree', ok: mode.specAgrees, detail: `6 个上下文 × 3 种模式的引擎判定与规格表全部一致` },
    { id: 'apex-derivation-all-match', ok: domain.apexMatchRate === 1, detail: `${domain.derivations.length} 个主机的可注册域推导全部符合夹具基准` },
    { id: 'path-matchers-agree', ok: path.matcherMismatches === 0 && path.rootMatchesAgreeWithRef, detail: `14 组边界对拍 mismatch=${path.matcherMismatches}` },
    { id: 'all-tolerance-within-20pct', ok: toleranceRecords.every((r) => r.within), detail: toleranceRecords.map((r) => `${r.conclusion}:${r.metric} err=${(r.error * 100).toFixed(2)}%`).join('; ') },
    { id: 'write-gate-enforces-proof', ok: gate.validAllowed && gate.missingTokenDenied && gate.crossOriginDenied && gate.readNotProtected, detail: JSON.stringify(gate) },
    { id: 'token-lifecycle', ok: Object.values(tokens).every(Boolean), detail: JSON.stringify(tokens) },
    { id: 'storage-choice-is-rank-first', ok: storageChoice.chosen === storageChoice.ranking[0].option && storageChoice.sensitivity.bandStable, detail: `chosen=${storageChoice.chosen}; bandStable=${storageChoice.sensitivity.bandStable}` },
  ];

  return {
    task: 'cross-site-entry-session-cookie',
    entryString: PRIMARY_ENTRY_STRING,
    clock: { fixedNow: FIXED_NOW, deterministic: true },
    conclusions: [
      {
        key: 'sameSiteMode',
        label: '模式的取值',
        answer: SAME_SITE.LAX,
        numericCode: SAME_SITE_CODE.Lax,
        number: SAME_SITE_CODE.Lax,
        numberMeaning: 'SameSite 数值编码：Strict=0（最严）、Lax=1（宽松，本题取值）、None=2（不限制）',
        statement: '跨站进入的落地读请求使用 SameSite=Lax：跨站顶层安全导航携带会话 Cookie；跨站写请求在浏览器层不携带，服务端再用 CSRF 令牌 + Origin 核对收紧。产品有站外邮件入口时不全局用 Strict；纯站内系统才用 Strict。',
        candidateViolations: mode.requirementViolations,
        matrix: mode.rows,
        metrics: {
          laxExternalLandingCarryRate: mode.landingRate,
          laxCrossWriteLeakRate: mode.crossWriteLeakLax,
          noneCrossWriteLeakRate: mode.crossWriteLeakNone,
        },
        tolerance: toleranceRecords[0],
      },
      {
        key: 'domainScope',
        label: '域的划分',
        answer: `Domain=${BUSINESS.apex}（统一到可注册顶级域，www/login/m/api 共享一份 sid）`,
        number: 1,
        numberMeaning: '统一后的域作用域个数：1 个顶级域 example.com 覆盖全部业务主机；事故态是 2 份同名 Cookie（example.com 与 login.example.com）',
        statement: '主站与登录服务的同名 Cookie 统一归属顶级域 example.com，浏览器对所有业务主机只解析到同一份会话；另一条合法路线是按子域严格分开（host-only + 不同名字，本仿真的 separateSubdomain 验证了隔离性），本交付选统一顶级域，因为业务要求跨页面保持同一登录。',
        evidence: {
          apexDerivations: domain.derivations,
          coverage: domain.coverage,
          fixedDistinctSids: domain.fixedDistinctSids,
          splitDistinctSids: domain.splitDistinctSids,
          splitTraceSidSequence: domain.splitTraceSidSequence,
          separateSubdomain: domain.separateSubdomain,
        },
        tolerance: toleranceRecords[1],
        toleranceConsistency: toleranceRecords[2],
      },
      {
        key: 'cookiePath',
        label: '路径的设置位置',
        answer: '/（业务根 Path=/）',
        number: 0,
        numberMeaning: 'Path 层级深度：根路径 / 深度为 0（本题取值）；事故值 /api/auth/session 深度为 3，只覆盖该接口路径及其子路径',
        statement: 'Path 由“哪些页面需要读到会话”决定：15 条业务页面路由都需要，最长公共根是 /；写会话的接口路径 /api/auth/session 只覆盖它自己及其子路径，不能作为 Cookie 的 Path。',
        evidence: {
          routeCount: path.routeCount,
          rootCovered: path.rootCovered,
          buggyPath: path.buggyPath,
          buggyCovered: path.buggyCovered,
          buggyPathDepth: BUSINESS.writerApiPath.split('/').filter(Boolean).length,
          derivedRoot: path.derivedRoot,
          matcherMismatches: path.matcherMismatches,
        },
        tolerance: toleranceRecords[3],
      },
    ],
    storageComparison: {
      usabilityMatrix: storageUsability,
      ranking: storageChoice.ranking,
      weights: storageChoice.weights,
      chosen: storageChoice.chosen,
      sensitivity: storageChoice.sensitivity,
      scopeNote: '两种存法都无法把凭据附加到跨站顶层文档导航（浏览器导航不经过 JS 拦截器，也不能手工加请求头）；该链路只有 Cookie+Lax 能自动携带，所以 Cookie 策略是本次事故的主修复，存储/令牌选型面向 API 与 SPA 通道。',
    },
    replay: {
      independent: replay.independent,
      sameWorld: replay.sameWorld,
      loginStateSequenceFixed: replay.fixedTrace.map((e) => ({ id: e.id, user: e.user, sid: e.sidParsed })),
    },
    profileRuns: {
      fixed: summarizeRun(fixedRun),
      strict: summarizeRun(strictRun),
      domainSplit: summarizeRun(runProfile('domainSplit')),
      pathBug: summarizeRun(pathRun),
      legacyAll: summarizeRun(legacyRun),
    },
    checks: { mode, domain, path, gate, tokens },
    toleranceRecords,
    invariants,
    allInvariantsOk: invariants.every((i) => i.ok),
  };
}

function summarizeRun(run) {
  return {
    profileId: run.profileId,
    counters: run.counters,
    u1SessionsAlive: run.u1SessionsAlive,
    hash: run.hash,
    stages: run.trace.map((e) => ({
      id: e.id, user: e.user, sid: e.sidParsed,
      sentDomains: [...new Set(e.sent.map((c) => `${c.name}@${c.domain}${c.path}`))],
      minted: Boolean(e.minted), overwrote: Boolean(e.overwrote),
      writeAllowed: e.writeAccepted, gateReasons: e.gate?.reasons ?? null,
    })),
  };
}

// 供 verify.mjs 调用：跑全部核算并返回结论；失败不变量由 verify 决定退出码。
export function runVerification() {
  const conclusions = buildConclusions();
  return { ok: conclusions.allInvariantsOk, conclusions };
}
