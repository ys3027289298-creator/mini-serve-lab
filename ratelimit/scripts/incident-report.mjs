#!/usr/bin/env node
// 限流键修复的确定性核验脚本：回放 428 张工单背后的三种机制
// （地址单键误伤整栋楼 → 账号键隔离 → 两层收口账号农场），
// 打印写字楼额度乘积与「误伤率 / 被绕比例」权衡表，并对关键不变量做断言。
// 无随机、无网络、无外部依赖，可重复运行：
//   node ratelimit/scripts/incident-report.mjs

import assert from 'node:assert/strict';
import {
  createFixedWindowCounter,
  createIdentityRateLimiter,
  officeAddressLimit,
  evaluateKeyScheme,
  chooseKeyScheme,
  rateLimitUserMessage,
  DEFAULT_ACCOUNT_POLICY,
  DEFAULT_ADDRESS_POLICY,
} from '../src/identity-ratelimit.mjs';

const line = '─'.repeat(76);
const pct = (x) => `${(x * 100).toFixed(1)}%`;

function manualClock(start = 0) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; }, set: (v) => { t = v; } };
}

const BUILDING_IP = '203.0.113.42';
const failures = [];
function check(name, cond, detail = '') {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? `（${detail}）` : ''}`);
  if (!cond) failures.push(name);
}

console.log('限流键与业务身份：428 张工单复盘核验（identity-ratelimit.mjs）');
console.log(line);

// 1) 工单聚合事实（来自复盘叙述）
console.log('1. 工单聚合');
console.log('   季度同质工单 428 张；按来源地址聚合，391 张落在同一地址；');
console.log(`   该地址是写字楼统一出口（NAT），楼内几百人共享一个来源地址。`);
console.log(`   聚合占比：${pct(391 / 428)} 的工单来自同一个出口。`);
check('391/428 聚合占比 ≈ 91.3%', Math.abs(391 / 428 - 0.9136) < 0.001);

// 2) 旧方案回放：键=来源地址，额度按单人设计（示例：10 次/分钟），整栋楼共用一个桶
console.log(line);
console.log('2. 旧方案回放：地址单键 + 单人额度 10 次/分，楼内峰值 120 次请求打同一桶');
{
  const c = manualClock();
  const old = createFixedWindowCounter({ limit: 10, windowMs: 60_000, now: c.now });
  let ok = 0;
  let denied = 0;
  for (let i = 0; i < 120; i += 1) {
    if (old.hit(`ip:${BUILDING_IP}`).ok) ok += 1;
    else denied += 1;
  }
  console.log(`   放行 ${ok} / 拒绝 ${denied}；拒绝率 ${pct(denied / 120)}——几百人平摊单人额度，谁都不够用。`);
  check('旧地址桶只放行 10 次', ok === 10);
  check('旧地址桶拒绝 110 次', denied === 110);
}

// 3) 键修复回放：登录后按账号分桶；地址层按办公室人数乘积放宽到 40/分
console.log(line);
console.log('3. 键修复回放：账号键隔离 + 地址层按乘积放宽');
const office = officeAddressLimit({ perUserLimit: 1, people: 400, peakRatio: 0.1 });
console.log(`   写字楼测算：并发用户 = 400 × 10% = ${office.concurrentUsers}；`
  + `地址层总量 = 单用户切片 ${office.perUserLimit} × ${office.people} × ${office.peakRatio}`
  + ` = ${office.raw}，取整 ${office.limit} 次/分。`);
{
  const c = manualClock();
  const rl = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1_000 },
    address: { limit: office.limit, windowMs: 60_000 },
  });
  let userOk = 0;
  for (let i = 0; i < 40; i += 1) {
    c.tick(1_000);
    const r = rl.check({ accountId: `employee-${i}`, ip: BUILDING_IP });
    if (r.allowed) userOk += 1;
  }
  c.set(40_000);
  let anonDenied = 0;
  for (let i = 0; i < 5; i += 1) {
    const r = rl.check({ ip: BUILDING_IP });
    if (!r.allowed && r.layer === 'address') anonDenied += 1;
  }
  console.log(`   40 个峰值并发登录用户各 1 次：放行 ${userOk}/40（换账号键当天报障消失，428→9）；`);
  console.log(`   楼内 5 次匿名溢出：地址层拒绝 ${anonDenied}/5。`);
  check('40 个正常登录用户全部放行', userOk === 40);
  check('匿名溢出由地址层拦截 5 次', anonDenied === 5);
}

// 4) 剩下的 9 张：一个人刷接口，被紧的账号层挡住
console.log(line);
console.log('4. 残留工单回放：单个账号 1 秒内刷 10 次（账号层默认 5 次/秒）');
{
  const c = manualClock();
  const rl = createIdentityRateLimiter({ now: c.now }); // 默认账号 5/1s、地址 60/60s
  let ok = 0;
  const layers = new Set();
  for (let i = 0; i < 10; i += 1) {
    const r = rl.check({ accountId: 'single-abuser', ip: '198.51.100.7' });
    if (r.allowed) ok += 1;
    else layers.add(r.layer);
  }
  console.log(`   放行 ${ok} / 拒绝 ${10 - ok}，拒绝层 = ${[...layers].join(',')}；`
    + `提示文案：「${rateLimitUserMessage({ layer: 'account', retryAfterMs: 1000 })}」。`);
  check('单账号刷接口只放行 5 次', ok === 5);
  check('拒绝全部发生在账号层', layers.size === 1 && layers.has('account'));
  check('默认账号策略为每秒几次', DEFAULT_ACCOUNT_POLICY.limit === 5 && DEFAULT_ACCOUNT_POLICY.windowMs === 1000);
  check('默认地址策略为每分钟几十次', DEFAULT_ADDRESS_POLICY.limit === 60 && DEFAULT_ADDRESS_POLICY.windowMs === 60_000);
}

// 5) 账号农场：换号绕账号层，但绕不过同一出口的地址总闸
console.log(line);
console.log('5. 账号农场回放：60 个账号各发 1 次，同一出口，地址闸 40/分');
{
  const c = manualClock();
  const rl = createIdentityRateLimiter({
    now: c.now,
    account: { limit: 5, windowMs: 1_000 },
    address: { limit: office.limit, windowMs: 60_000 },
  });
  let allowed = 0;
  let addrDenied = 0;
  for (let i = 0; i < 60; i += 1) {
    const r = rl.check({ accountId: `farm-${i}`, ip: BUILDING_IP });
    if (r.allowed) allowed += 1;
    if (r.layer === 'address') addrDenied += 1;
  }
  console.log(`   账号层视角：60 个号都在各自额度内；地址层收口：放行 ${allowed}，地址层拒绝 ${addrDenied}。`);
  check('农场流量被地址闸收口为 40 放行', allowed === 40);
  check('地址层拒绝 20 个农场请求', addrDenied === 20);

  const noAddr = createIdentityRateLimiter({
    now: manualClock().now,
    account: { limit: 5, windowMs: 1_000 },
    address: false,
  });
  let farmAll = 0;
  for (let i = 0; i < 60; i += 1) {
    if (noAddr.check({ accountId: `farm-${i}`, ip: BUILDING_IP }).allowed) farmAll += 1;
  }
  console.log(`   对照（只留账号层）：60 个农场账号全部放行 → 换号即可绕过，所以地址层必须留。`);
  check('关闭地址层时 60 农场请求全放行', farmAll === 60);
}

// 6) 乘积额度扫掠：不同人数/峰值比例下的地址总量
console.log(line);
console.log('6. 地址层总量乘积扫掠（perUserLimit=10 次/分，limit=ceil(perUserLimit×people×peakRatio)）');
for (const people of [50, 200, 400, 800]) {
  for (const peakRatio of [0.1, 0.25]) {
    const r = officeAddressLimit({ perUserLimit: 10, people, peakRatio });
    console.log(`   人数 ${String(people).padStart(4)} × 峰值 ${String(peakRatio).padStart(4)}`
      + ` → 并发 ${String(r.concurrentUsers).padStart(5)} → 地址额度 ${String(r.limit).padStart(4)} 次/分`);
    assert.ok(r.limit >= r.raw - 1e-9);
  }
}

// 7) 权衡模型：两套做法各算误伤率与被绕比例，按哪个更疼选
console.log(line);
console.log('7. 选键权衡模型（100 人写字楼、峰值比例 0.5、正常 1 次/秒/人 → 正常需求 50/s；');
console.log('   攻击者目标 100/s、农场 100 号；账号层 2/s；旧地址窄桶 1/s；两层地址宽闸 50/s）');
const trade = {
  people: 100, peakRatio: 0.5, normalRate: 1, attackRate: 100, farmAccounts: 100,
  accountPolicy: { limit: 2, windowMs: 1_000 },
  addressPolicy: { limit: 50, windowMs: 1_000 },
};
const rows = [
  evaluateKeyScheme('address-only', { ...trade, addressPolicy: { limit: 1, windowMs: 1_000 } }),
  evaluateKeyScheme('account-only', trade),
  evaluateKeyScheme('two-layer', trade),
];
console.log(`   ${'方案'.padEnd(14)}${'误伤率'.padStart(10)}${'被绕比例'.padStart(12)}${'攻击穿过速率'.padStart(14)}`);
for (const r of rows) {
  console.log(`   ${r.scheme.padEnd(14)}${pct(r.falseRejectRatio).padStart(10)}${pct(r.bypassRatio).padStart(12)}`
    + `${String(r.attackCapacityPerSec).padStart(12)}/s`);
}
const profiles = [
  { label: '误伤更疼（wF=0.9, wB=0.1），只在两套单键间挑', opts: { falseInjuryWeight: 0.9, bypassWeight: 0.1, schemes: ['address-only', 'account-only'] }, expect: 'account-only' },
  { label: '被绕更疼（wF=0.1, wB=0.9），只在两套单键间挑', opts: { falseInjuryWeight: 0.1, bypassWeight: 0.9, schemes: ['address-only', 'account-only'] }, expect: 'address-only' },
  { label: '等权（0.5/0.5），三个方案一起挑', opts: { falseInjuryWeight: 0.5, bypassWeight: 0.5 }, expect: 'two-layer' },
];
for (const p of profiles) {
  const choice = chooseKeyScheme(rows, p.opts);
  console.log(`   ${p.label} → 推荐 ${choice.recommended}（期望 ${p.expect}）`);
  check(`决策符合权重偏好：${p.expect}`, choice.recommended === p.expect);
}

console.log(line);
if (failures.length) {
  console.error(`核验未通过：${failures.length} 项失败 → ${failures.join('；')}`);
  process.exit(1);
}
console.log('全部不变量核验通过：键随身份、两层有序、乘积定容、权衡可算。');
