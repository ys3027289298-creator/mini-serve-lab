
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessions } from '../src/session.mjs';
import { createDcSessionTopology, ROUTING_POLICIES } from '../src/routing.mjs';

function clock(start = 0) { let t = start; return { now: () => t, set: (ms) => { t = ms; }, tick: (ms) => { t += ms; } }; }

test('primary-pin：踢出后任意机房下一拍立即判失效，零视图不一致', () => {
  const c = clock();
  const primary = createSessions({ ttlMs: 60_000, now: c.now });
  const topo = createDcSessionTopology({
    primary, policy: ROUTING_POLICIES.PRIMARY_PIN,
    dcs: [{ id: 'dc-a', cacheTtlMs: 30 }, { id: 'dc-b', cacheTtlMs: 60 }], now: c.now,
  });
  const id = topo.login('u1');
  c.tick(5);
  assert.equal(topo.read(id, { dcId: 'dc-a' }).verdict.authenticated, true);
  topo.revoke(id); // 主库踢出/登出
  c.tick(1);
  for (const dc of ['dc-a', 'dc-b']) {
    const r = topo.read(id, { dcId: dc });
    assert.equal(r.verdict.authenticated, false, `${dc} 应立即看到失效`);
    assert.equal(r.mismatch, false);
  }
  assert.equal(topo.mismatchCount(), 0);
});

test('centralized：中心化存储语义同主路由，零不一致', () => {
  const c = clock();
  const primary = createSessions({ ttlMs: 60_000, now: c.now });
  const topo = createDcSessionTopology({ primary, policy: ROUTING_POLICIES.CENTRALIZED, now: c.now });
  const id = topo.login('u1');
  topo.revokeAll('u1');
  assert.equal(topo.read(id, { dcId: 'dc-a' }).verdict.authenticated, false);
  assert.equal(topo.mismatchCount(), 0);
});

test('nearest-cache 复现「办公室掉线、回家又好了」：同一时刻两机房裁决相反', () => {
  const c = clock(0);
  const primary = createSessions({ ttlMs: 60_000, now: c.now });
  const topo = createDcSessionTopology({
    primary, policy: ROUTING_POLICIES.NEAREST_CACHE,
    // 办公室机房缓存 TTL 短（激进回源），家机房 TTL 长（旧快照留得久）
    dcs: [{ id: 'office', cacheTtlMs: 5 }, { id: 'home', cacheTtlMs: 60 }],
    now: c.now,
  });
  const id = topo.login('u1');

  // t=0：办公室先读，回源并缓存
  c.set(0);
  assert.equal(topo.read(id, { dcId: 'office' }).verdict.authenticated, true);
  // t=5：家（路由到家）首次读，回源并缓存自己的快照
  c.set(5);
  assert.equal(topo.read(id, { dcId: 'home' }).verdict.authenticated, true);

  // t=10：主库发生踢出（互踢/改密/登出）
  c.set(10);
  topo.revoke(id);

  // t=11：办公室缓存已过 TTL(5) → 回源看到失效 → 掉线
  c.set(11);
  const office = topo.read(id, { dcId: 'office' });
  assert.equal(office.verdict.authenticated, false);
  assert.equal(office.servedBy, 'primary-readthrough');
  assert.equal(office.mismatch, false); // 它回源了，与真值一致

  // 同一时刻回家：家缓存才 6ms，TTL 60 未过 → 仍判有效 → 「又好了」
  const home = topo.read(id, { dcId: 'home' });
  assert.equal(home.verdict.authenticated, true);
  assert.equal(home.servedBy, 'dc-cache');
  assert.equal(home.mismatch, true); // 缓存视图与主库真值不一致

  const views = topo.viewsAcrossDcs(id); // 注意：viewsAcrossDcs 会再读一次，时间不变
  // 上面 home 已被读但缓存仍在；views 里 office 再次回源（仍失效）、home 仍命中旧缓存
  const byDc = Object.fromEntries(views.map((v) => [v.dcId, v]));
  assert.equal(byDc.office.authenticated, false);
  assert.equal(byDc.home.authenticated, true);
});

test('nearest-cache：踢出后暖缓存造成 stale accept，直到各自 TTL 过期', () => {
  const c = clock(0);
  const primary = createSessions({ ttlMs: 60_000, now: c.now });
  const topo = createDcSessionTopology({
    primary, policy: ROUTING_POLICIES.NEAREST_CACHE,
    dcs: [{ id: 'dc-a', cacheTtlMs: 30 }], now: c.now,
  });
  const id = topo.login('u1');
  c.set(0); topo.read(id, { dcId: 'dc-a' }); // 暖缓存
  c.set(10); topo.revoke(id);
  c.set(20);
  const stale = topo.read(id, { dcId: 'dc-a' }); // 缓存年龄 20 < 30
  assert.equal(stale.verdict.authenticated, true); // 错误地仍登录
  assert.equal(stale.mismatch, true);
  c.set(31);
  const fresh = topo.read(id, { dcId: 'dc-a' }); // 缓存过期 → 回源
  assert.equal(fresh.verdict.authenticated, false);
  assert.equal(fresh.mismatch, false);
});

test('未知机房抛错', () => {
  const topo = createDcSessionTopology({ primary: createSessions(), dcs: [{ id: 'a', cacheTtlMs: 1 }] });
  assert.throws(() => topo.read('x', { dcId: 'zzz' }), /未知机房/);
});
