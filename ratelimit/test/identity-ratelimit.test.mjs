
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LAYER_ACCOUNT,
  LAYER_ADDRESS,
  resolveCallerKey,
  normalizeAddress,
  sourceAddressFromRequest,
  createMemoryWindowStore,
  prefixWindowStore,
  createFixedWindowCounter,
  createIdentityRateLimiter,
  officeAddressLimit,
  policyRatePerSec,
  evaluateKeyScheme,
  compareKeySchemes,
  chooseKeyScheme,
  rateLimitUserMessage,
  identityRateLimitMiddleware,
  DEFAULT_ACCOUNT_POLICY,
  DEFAULT_ADDRESS_POLICY,
} from '../src/identity-ratelimit.mjs';
import { createChain, json } from '../../middleware/src/middleware.mjs';

function clock(start = 0) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; }, set: (v) => { t = v; } };
}

const BUILDING_IP = '203.0.113.42'; // 事故中那栋写字楼的统一出口

// ── 键的解析：键要唯一标识调用方，登录后用账号，登录前才用地址 ──────────────

test('有账号时键取账号，即使同时带了来源地址', () => {
  const k = resolveCallerKey({ accountId: 7, ip: BUILDING_IP });
  assert.equal(k.scope, 'account');
  assert.equal(k.key, 'account:7');
  assert.equal(k.id, '7');
  assert.equal(k.address, BUILDING_IP);
});

test('userId / ctx.user.id 等登录态字段都能识别为账号身份', () => {
  assert.equal(resolveCallerKey({ userId: 'u-1', ip: '1.2.3.4' }).key, 'account:u-1');
  assert.equal(resolveCallerKey({ uid: 42 }).key, 'account:42');
  assert.equal(resolveCallerKey({ user: { id: 'u9' } }).key, 'account:u9');
  assert.equal(resolveCallerKey({ account: { uid: 'a7' } }).key, 'account:a7');
});

test('无账号时键取来源地址', () => {
  const k = resolveCallerKey({ ip: '203.0.113.9' });
  assert.equal(k.scope, 'address');
  assert.equal(k.key, 'ip:203.0.113.9');
});

test('账号字段是空白时回落地址（登录态失效/字段为空）', () => {
  const k = resolveCallerKey({ accountId: '   ', ip: '10.0.0.1' });
  assert.equal(k.scope, 'address');
  assert.equal(k.key, 'ip:10.0.0.1');
});

test('账号与地址都没有归 anonymous 共享桶', () => {
  assert.equal(resolveCallerKey({}).key, 'anonymous');
});

test('地址归一化：去 ::ffff: 前缀、小写', () => {
  assert.equal(normalizeAddress('::ffff:203.0.113.1'), '203.0.113.1');
  assert.equal(normalizeAddress('  203.0.113.1  '), '203.0.113.1');
  assert.equal(normalizeAddress('2001:DB8::1'), '2001:db8::1');
});

test('来源地址解析：req.ip → XFF 首跳 → X-Real-IP → socket，头名大小写不敏感', () => {
  assert.equal(sourceAddressFromRequest({ ip: '10.0.0.1' }), '10.0.0.1');
  assert.equal(
    sourceAddressFromRequest({ headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } }),
    '203.0.113.7',
  );
  assert.equal(sourceAddressFromRequest({ headers: { 'X-Real-IP': '198.51.100.8' } }), '198.51.100.8');
  assert.equal(
    sourceAddressFromRequest({ headers: {}, socket: { remoteAddress: '::ffff:198.51.100.2' } }),
    '198.51.100.2',
  );
  // 代理头优先于 socket 地址（否则拿到的是代理而不是真实来源）
  assert.equal(
    sourceAddressFromRequest({ headers: { 'X-Forwarded-For': '203.0.113.7' }, socket: { remoteAddress: '10.0.0.254' } }),
    '203.0.113.7',
  );
});

// ── 固定窗口计数：缓存累加、TTL 与窗口对齐 ─────────────────────────────────

test('固定窗口内计数累加，超限拒绝并给出窗口剩余等待', () => {
  const c = clock();
  const w = createFixedWindowCounter({ limit: 2, windowMs: 1000, now: c.now });
  assert.equal(w.hit('k').ok, true);
  assert.equal(w.hit('k').ok, true);
  const r = w.hit('k');
  assert.equal(r.ok, false);
  assert.equal(r.count, 3);
  assert.equal(r.retryAfterMs, 1000);
  c.tick(1000);
  assert.equal(w.hit('k').ok, true); // 窗口滑过，计数归零开新窗
});

test('拒绝等待 = 窗口剩余时间', () => {
  const c = clock();
  const w = createFixedWindowCounter({ limit: 1, windowMs: 1000, now: c.now });
  w.hit('k');
  c.tick(400);
  const r = w.hit('k');
  assert.equal(r.ok, false);
  assert.equal(r.retryAfterMs, 600);
});

test('缓存 TTL 每次都对齐到同一窗口结束点', () => {
  const mem = createMemoryWindowStore();
  const ttls = [];
  const store = {
    get: (k) => mem.get(k),
    set: (k, e, ttl) => { mem.set(k, e); ttls.push(ttl); },
    delete: (k) => mem.delete(k),
  };
  const c = clock();
  const w = createFixedWindowCounter({ limit: 1, windowMs: 1000, now: c.now, store });
  w.hit('k');              // 窗口起点 t=0
  c.tick(250);
  w.hit('k');              // 窗口内第二次
  assert.deepEqual(ttls, [1000, 750]);
  assert.equal(mem.get('k').resetAt, 1000);
});

test('非法策略参数抛 RangeError', () => {
  assert.throws(() => createFixedWindowCounter({ limit: 0, windowMs: 1000 }), RangeError);
  assert.throws(() => createFixedWindowCounter({ limit: 2, windowMs: 0 }), RangeError);
});

// ── 两层策略的默认形态：账号每秒几次，地址每分钟几十次 ──────────────────────

test('默认阈值体现两层粒度差：账号 5/1s，地址 60/60s，limit 差约一个量级', () => {
  const l = createIdentityRateLimiter({ now: clock().now });
  assert.deepEqual(l.policies.account, DEFAULT_ACCOUNT_POLICY);
  assert.deepEqual(l.policies.address, DEFAULT_ADDRESS_POLICY);
  assert.equal(l.policies.account.limit, 5);
  assert.equal(l.policies.account.windowMs, 1_000);
  assert.equal(l.policies.address.limit, 60);
  assert.equal(l.policies.address.windowMs, 60_000);
  assert.ok(l.policies.address.limit / l.policies.account.limit >= 8); // 数值差约一个量级
  assert.equal(l.policies.address.windowMs / l.policies.account.windowMs, 60); // 窗口粒度差 60 倍
});

// ── 事故核心场景：账号隔离 ─────────────────────────────────────────────────

test('同一出口下不同账号各自独立分桶：一个账号打满不拖累另一个（写字楼修复）', () => {
  const c = clock();
  const l = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 2, windowMs: 1000 },
    address: { limit: 1000, windowMs: 60_000 }, // 地址层给足，专测账号隔离
  });
  const reqA = { accountId: 'employee-A', ip: BUILDING_IP };
  const reqB = { accountId: 'employee-B', ip: BUILDING_IP };
  assert.equal(l.check(reqA).allowed, true);
  assert.equal(l.check(reqA).allowed, true);
  const blockedA = l.check(reqA);
  assert.equal(blockedA.allowed, false);
  assert.equal(blockedA.layer, LAYER_ACCOUNT);
  // B 是独立账号桶，仍有完整配额——楼里几百人不再平摊一个 IP 桶
  const b1 = l.check(reqB);
  const b2 = l.check(reqB);
  assert.equal(b1.allowed, true);
  assert.equal(b2.allowed, true);
  assert.equal(b2.layer, null); // 放行结果不带失败层
  const b3 = l.check(reqB);
  assert.equal(b3.allowed, false);
  assert.equal(b3.layer, LAYER_ACCOUNT); // B 自己的第 3 次才触顶，与 A 无关
  assert.equal(l.addressWindow(BUILDING_IP).count, 4); // A2+B2 共 4 次过地址层（A3/B3 短路在账号层）
});

test('单个刷接口的人被账号层挡住（428→9 后剩下的那 9 张）', () => {
  const c = clock();
  const l = createIdentityRateLimiter({ now: c.now }); // 账号 5 次/秒
  let allowed = 0;
  let denied = 0;
  const layers = new Set();
  for (let i = 0; i < 10; i += 1) {
    const r = l.check({ accountId: 'scraper', ip: '198.51.100.7' });
    if (r.allowed) allowed += 1;
    else { denied += 1; layers.add(r.layer); }
  }
  assert.equal(allowed, 5);
  assert.equal(denied, 5);
  assert.deepEqual([...layers], [LAYER_ACCOUNT]);
  const last = l.check({ accountId: 'scraper', ip: '198.51.100.7' });
  assert.equal(last.retryAfterMs, 1000); // 秒级窗口
});

// ── 地址层：匿名总闸 + 账号农场兜底 ────────────────────────────────────────

test('匿名请求按来源地址共享桶，超限由地址层拒绝', () => {
  const c = clock();
  const l = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1000 },
    address: { limit: 3, windowMs: 60_000 },
  });
  const anon = { ip: BUILDING_IP };
  assert.equal(l.check(anon).allowed, true);
  assert.equal(l.check(anon).allowed, true);
  assert.equal(l.check(anon).allowed, true);
  const r = l.check(anon);
  assert.equal(r.allowed, false);
  assert.equal(r.layer, LAYER_ADDRESS);
  assert.equal(r.scope, 'address');
  assert.equal(r.retryAfterSeconds, 60);
});

test('账号农场：60 个账号各发 1 次，账号层全过，地址总闸收口 40/20', () => {
  const c = clock();
  // 乘积口径：单用户分钟切片 1 × 400 人 × 峰值比例 0.1 = 40（每分钟几十次的出口总闸）
  const address = officeAddressLimit({ perUserLimit: 1, people: 400, peakRatio: 0.1 });
  assert.equal(address.limit, 40);
  const l = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1000 },
    address: { limit: address.limit, windowMs: 60_000 },
  });
  let allowed = 0;
  let addressDenied = 0;
  let accountDenied = 0;
  for (let i = 0; i < 60; i += 1) {
    const r = l.check({ accountId: `farm-${i}`, ip: BUILDING_IP });
    if (r.allowed) allowed += 1;
    else if (r.layer === LAYER_ADDRESS) addressDenied += 1;
    else if (r.layer === LAYER_ACCOUNT) accountDenied += 1;
  }
  assert.equal(allowed, 40);
  assert.equal(addressDenied, 20);
  assert.equal(accountDenied, 0); // 每个农场账号都在账号额度内，正是必须留地址层的原因
});

test('对照：关掉地址层，同样 60 个农场账号全部放行（账号键可被换号绕过）', () => {
  const c = clock();
  const l = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1000 },
    address: false,
  });
  let allowed = 0;
  for (let i = 0; i < 60; i += 1) {
    if (l.check({ accountId: `farm-${i}`, ip: BUILDING_IP }).allowed) allowed += 1;
  }
  assert.equal(allowed, 60);
});

test('事故回放：写字楼 40 个峰值并发用户各 1 次全部放行，楼内匿名溢出被地址层拦', () => {
  const c = clock();
  const address = officeAddressLimit({ perUserLimit: 1, people: 400, peakRatio: 0.1 });
  const l = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1000 },
    address: { limit: address.limit, windowMs: 60_000 },
  });
  // 40 个真实登录用户（= 400 人 × 10% 峰值比例），分布在峰值一分钟内（每用户 1 次）
  for (let i = 0; i < 40; i += 1) {
    c.tick(1000);
    const r = l.check({ accountId: `employee-${i}`, ip: BUILDING_IP });
    assert.equal(r.allowed, true, `用户 ${i} 不应被误限`);
  }
  assert.equal(l.addressWindow(BUILDING_IP).count, 40);
  // 再来 5 个楼内匿名请求：总量超过按人数乘积算出的 40
  c.set(40_000);
  for (let i = 0; i < 5; i += 1) {
    const r = l.check({ ip: BUILDING_IP });
    assert.equal(r.allowed, false);
    assert.equal(r.layer, LAYER_ADDRESS);
  }
});

// ── 判定顺序：先账号再地址 ─────────────────────────────────────────────────

test('两层同时饱和时，第一个失败的是账号层（顺序不可调换）', () => {
  const c = clock();
  const l = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 1, windowMs: 1000 },
    address: { limit: 2, windowMs: 60_000 },
  });
  // 先用 B、C 两个账号把地址桶填到 2（各自账号桶只发 1 次，不触发账号层）
  assert.equal(l.check({ accountId: 'B', ip: BUILDING_IP }).allowed, true);
  assert.equal(l.check({ accountId: 'C', ip: BUILDING_IP }).allowed, true);
  // 目标账号 A 的第一次请求：账号层通过，地址层已满 → 地址层拒绝
  const a1 = l.check({ accountId: 'A', ip: BUILDING_IP });
  assert.equal(a1.allowed, false);
  assert.equal(a1.layer, LAYER_ADDRESS);
  assert.deepEqual(a1.layers.map((x) => x.layer), [LAYER_ACCOUNT, LAYER_ADDRESS]);
  // 地址计数按缓存 INCR 语义已累加到 3（A1 这次被地址层拒绝也计数）
  assert.equal(l.addressWindow(BUILDING_IP).count, 3);
  // A 的第二次请求：账号层也满了 → 短路在账号层，不再查/消耗地址层
  const a2 = l.check({ accountId: 'A', ip: BUILDING_IP });
  assert.equal(a2.allowed, false);
  assert.equal(a2.layer, LAYER_ACCOUNT);
  assert.equal(a2.retryAfterMs, 1000);
  assert.equal(a2.layers.length, 1); // 短路：只记录了账号层
  assert.equal(a2.layers[0].layer, LAYER_ACCOUNT);
  // 地址桶计数停在 3，没有被 A 的第二次请求继续累加
  assert.equal(l.addressWindow(BUILDING_IP).count, 3);
});

test('只有一层启用时按启用层工作；两层都关抛错', () => {
  const c = clock();
  const onlyAccount = createIdentityRateLimiter({ now: c.now, address: false, account: { limit: 1, windowMs: 1000 } });
  assert.equal(onlyAccount.check({ accountId: 'a' }).allowed, true);
  assert.equal(onlyAccount.check({ accountId: 'a' }).layer, LAYER_ACCOUNT);
  const onlyAddress = createIdentityRateLimiter({ now: c.now, account: false, address: { limit: 1, windowMs: 1000 } });
  assert.equal(onlyAddress.check({ ip: '1.1.1.1' }).allowed, true);
  assert.equal(onlyAddress.check({ ip: '1.1.1.1' }).layer, LAYER_ADDRESS);
  assert.throws(() => createIdentityRateLimiter({ account: false, address: false }), RangeError);
});

test('共享缓存 store 时两层键各自加前缀，不串桶', () => {
  const c = clock();
  const raw = new Map();
  const store = { get: (k) => raw.get(k), set: (k, e) => raw.set(k, e), delete: (k) => raw.delete(k) };
  const l = createIdentityRateLimiter({
    now: c.now,
    store,
    account: { limit: 5, windowMs: 1000 },
    address: { limit: 60, windowMs: 60_000 },
  });
  l.check({ accountId: 'a', ip: '1.1.1.1' });
  assert.ok(raw.has('idrl:account:account:a'));
  assert.ok(raw.has('idrl:address:ip:1.1.1.1'));
  // 前缀适配器契约校验
  assert.throws(() => prefixWindowStore({}, 'p:'), TypeError);
});

test('reset 清空计数', () => {
  const c = clock();
  const l = createIdentityRateLimiter({ now: c.now, account: { limit: 1, windowMs: 1000 }, address: { limit: 100, windowMs: 60_000 } });
  l.check({ accountId: 'a', ip: '1.1.1.1' });
  assert.equal(l.check({ accountId: 'a', ip: '1.1.1.1' }).allowed, false);
  l.reset('account:a');
  assert.equal(l.check({ accountId: 'a', ip: '1.1.1.1' }).allowed, true);
  l.reset();
  assert.equal(l.accountWindow('a'), null);
});

// ── 写字楼额度乘积 ─────────────────────────────────────────────────────────

test('officeAddressLimit：单用户额度 × 人数 × 峰值比例', () => {
  // 并发用户 = 400 × 0.1 = 40；总量 = 单用户额度 10 × 并发 40 = 400
  const r = officeAddressLimit({ perUserLimit: 10, people: 400, peakRatio: 0.1 });
  assert.equal(r.concurrentUsers, 40);
  assert.equal(r.raw, 400);
  assert.equal(r.limit, 400);
  // 落在故事「每分钟几十次」量级的保守切片：1 × 400 × 0.1 = 40
  const small = officeAddressLimit({ perUserLimit: 1, people: 400, peakRatio: 0.1 });
  assert.equal(small.limit, 40);
});

test('乘积有小数时向上取整，保证峰值边界不缺额度', () => {
  const r = officeAddressLimit({ perUserLimit: 3, people: 10, peakRatio: 0.33 });
  assert.ok(Math.abs(r.raw - 9.9) < 1e-9);
  assert.equal(r.limit, 10);
  const floor = officeAddressLimit({ perUserLimit: 3, people: 10, peakRatio: 0.33, rounding: Math.floor });
  assert.equal(floor.limit, 9);
});

test('officeAddressLimit 拒绝非法输入', () => {
  assert.throws(() => officeAddressLimit({ perUserLimit: 0, people: 10, peakRatio: 0.1 }), RangeError);
  assert.throws(() => officeAddressLimit({ perUserLimit: 10, people: 0, peakRatio: 0.1 }), RangeError);
  assert.throws(() => officeAddressLimit({ perUserLimit: 10, people: 10, peakRatio: 1.5 }), RangeError);
  assert.throws(() => officeAddressLimit({ perUserLimit: 10, people: 10, peakRatio: 0.1, rounding: 'x' }), TypeError);
});

test('policyRatePerSec 把窗口配额换算成速率', () => {
  assert.equal(policyRatePerSec({ limit: 5, windowMs: 1000 }), 5);
  assert.equal(policyRatePerSec({ limit: 60, windowMs: 60_000 }), 1);
});

// ── 误伤率 vs 被绕概率：两套做法各算一遍，按哪个更疼挑 ─────────────────────

const ACCT_TIGHT = { limit: 2, windowMs: 1_000 };   // 账号层 2 次/秒
const ADDR_NARROW = { limit: 1, windowMs: 1_000 };   // 旧地址桶：单人量级 1 次/秒
const ADDR_WIDE = { limit: 50, windowMs: 1_000 };    // 写字楼乘积放宽后 50 次/秒

const TRADEOFF_PARAMS = {
  people: 100,
  peakRatio: 0.5,          // 峰值 50 个并发用户
  normalRate: 1,           // 每个正常用户 1 次/秒 → 正常总需求 D = 50/s
  attackRate: 100,         // 攻击者目标速率 100/s
  farmAccounts: 100,       // 账号农场 100 个号
};

test('粗键（地址-only，窄额度）：写字楼误伤率 98%，但单地址攻击者只能过 1%', () => {
  const r = evaluateKeyScheme('address-only', { ...TRADEOFF_PARAMS, addressPolicy: ADDR_NARROW });
  assert.equal(r.normalDemandPerSec, 50);
  assert.ok(Math.abs(r.falseRejectRatio - 0.98) < 1e-9);
  assert.equal(r.attackCapacityPerSec, 1);
  assert.ok(Math.abs(r.bypassRatio - 0.01) < 1e-9);
});

test('细键（账号-only）：正常用户零误伤，但百号农场 100% 绕过', () => {
  const r = evaluateKeyScheme('account-only', { ...TRADEOFF_PARAMS, accountPolicy: ACCT_TIGHT });
  assert.equal(r.falseRejectRatio, 0);
  assert.equal(r.attackCapacityPerSec, 200); // 100 账号 × 2/s
  assert.equal(r.bypassRatio, 1);            // 200 ≥ 攻击目标 100
});

test('两层组合：误伤归零，农场被地址宽闸收口到 50/s，绕过率 50%', () => {
  const r = evaluateKeyScheme('two-layer', {
    ...TRADEOFF_PARAMS,
    accountPolicy: ACCT_TIGHT,
    addressPolicy: ADDR_WIDE,
  });
  assert.equal(r.falseRejectRatio, 0);
  assert.equal(r.detail.falseRejectAccount, 0);
  assert.equal(r.detail.falseRejectAddress, 0);
  assert.equal(r.attackCapacityPerSec, 50); // min(100×2, 50)
  assert.equal(r.bypassRatio, 0.5);
});

test('单个刷接口者（A=1, v=10）在两层下穿过上限只有账号额度 2/s，绕过率 0.2', () => {
  const r = evaluateKeyScheme('two-layer', {
    ...TRADEOFF_PARAMS,
    farmAccounts: 1,
    attackRate: 10,
    accountPolicy: ACCT_TIGHT,
    addressPolicy: ADDR_WIDE,
  });
  assert.equal(r.attackCapacityPerSec, 2);
  assert.equal(r.bypassRatio, 0.2);
});

test('compareKeySchemes 一次给出三套行；未知方案抛错', () => {
  const cmp = compareKeySchemes({ ...TRADEOFF_PARAMS, accountPolicy: ACCT_TIGHT, addressPolicy: ADDR_WIDE });
  assert.equal(cmp.rows.length, 3);
  assert.ok(cmp.byScheme['two-layer']);
  assert.throws(() => evaluateKeyScheme('nope', {}), RangeError);
});

test('chooseKeyScheme：误伤更疼选细键，被绕更疼选粗键，等权选两层', () => {
  const rows = [
    evaluateKeyScheme('address-only', { ...TRADEOFF_PARAMS, addressPolicy: ADDR_NARROW }),
    evaluateKeyScheme('account-only', { ...TRADEOFF_PARAMS, accountPolicy: ACCT_TIGHT }),
    evaluateKeyScheme('two-layer', { ...TRADEOFF_PARAMS, accountPolicy: ACCT_TIGHT, addressPolicy: ADDR_WIDE }),
  ];

  const injuryFirst = chooseKeyScheme(rows, { falseInjuryWeight: 0.9, bypassWeight: 0.1, schemes: ['address-only', 'account-only'] });
  assert.equal(injuryFirst.recommended, 'account-only'); // 98% 误伤 vs 农场绕过

  const bypassFirst = chooseKeyScheme(rows, { falseInjuryWeight: 0.1, bypassWeight: 0.9, schemes: ['address-only', 'account-only'] });
  assert.equal(bypassFirst.recommended, 'address-only'); // 绕过更疼时粗键更稳

  const balanced = chooseKeyScheme(rows, { falseInjuryWeight: 0.5, bypassWeight: 0.5 });
  assert.equal(balanced.recommended, 'two-layer'); // 两层同时压低两头

  assert.throws(() => chooseKeyScheme(rows, { falseInjuryWeight: 0, bypassWeight: 0 }), RangeError);
});

// ── 用户可见文案与 HTTP 中间件 ─────────────────────────────────────────────

test('拒绝文案按失败层区分，带秒级等待；无结果时回到工单原句', () => {
  assert.equal(rateLimitUserMessage({ layer: LAYER_ACCOUNT, retryAfterMs: 2500 }), '操作过于频繁，请 3 秒后再试');
  assert.match(rateLimitUserMessage({ layer: LAYER_ADDRESS, retryAfterSeconds: 12 }), /^当前网络请求过于频繁，请 12 秒后再试$/);
  assert.equal(rateLimitUserMessage({}), '请求过于频繁，请稍后再试');
});

test('中间件：放行挂结论并调用 next；拒绝写 429/Retry-After/结构化 body 且不进下游', async () => {
  const c = clock();
  const limiter = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 1, windowMs: 60_000 },
    address: { limit: 100, windowMs: 60_000 },
  });
  const chain = createChain();
  let dbHits = 0;
  chain.use(identityRateLimitMiddleware(limiter));
  chain.use(async (ctx) => { dbHits += 1; json(ctx, 200, { ok: true }); });

  const ctx1 = { req: { accountId: 'a', ip: '1.1.1.1' }, res: {} };
  const r1 = await chain.handle(ctx1);
  assert.equal(r1.status, 200);
  assert.equal(dbHits, 1);
  assert.equal(ctx1.rateLimit.allowed, true);

  const ctx2 = { req: { accountId: 'a', ip: '1.1.1.1' }, res: {} };
  const r2 = await chain.handle(ctx2);
  assert.equal(r2.status, 429);
  assert.equal(dbHits, 1); // 被拒请求没有到达业务 handler
  assert.equal(r2.body.code, 'IDENTITY_RATE_LIMIT');
  assert.equal(r2.body.layer, LAYER_ACCOUNT);
  assert.equal(r2.body.message, '操作过于频繁，请 60 秒后再试');
  assert.equal(r2.headers['Retry-After'], '60');
  assert.equal(r2.headers['X-RateLimit-Layer'], LAYER_ACCOUNT);
  assert.equal(r2.headers['X-RateLimit-Scope'], 'account');
});

test('中间件识别上游认证挂在 ctx.account 上的登录态；地址层拒绝时响应层为 address', async () => {
  const c = clock();
  const limiter = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1000 },
    address: { limit: 1, windowMs: 60_000 },
  });
  const mw = identityRateLimitMiddleware(limiter);

  // 第一次：账号通过、地址桶（limit 1）通过
  const ctxOk = { req: { ip: '2.2.2.2' }, account: { id: 'ctx-user' }, res: {} };
  let nextCalled = 0;
  await mw(ctxOk, async () => { nextCalled += 1; });
  assert.equal(nextCalled, 1);
  assert.equal(ctxOk.rateLimit.accountId, 'ctx-user');
  assert.equal(ctxOk.rateLimit.allowed, true);

  // 第二次：账号仍有额度，但地址桶已满 → address 层拒绝
  const ctxDenied = { req: { ip: '2.2.2.2' }, account: { id: 'ctx-user' }, res: {} };
  await mw(ctxDenied, async () => { nextCalled += 1; });
  assert.equal(nextCalled, 1);
  assert.equal(ctxDenied.res.status, 429);
  assert.equal(ctxDenied.res.body.layer, LAYER_ADDRESS);
  assert.equal(ctxDenied.res.body.code, 'IDENTITY_RATE_LIMIT');
  assert.match(ctxDenied.res.body.message, /^当前网络请求过于频繁/);
});
