
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDbUniqueStore, createCacheTtlStore } from '../src/stores.mjs';

// 零延迟 IO：await 仍会让出微任务，足以复现异步交错下的裁决顺序
const microIo = async () => {};

test('DB 唯一索引：并发同键只有 1 个 claimed，其余读到 running', async () => {
  const store = createDbUniqueStore({ io: microIo });
  const results = await Promise.all([0, 1, 2, 3].map(() => store.begin('k')));
  assert.equal(results.filter((r) => r.status === 'claimed').length, 1);
  assert.equal(results.filter((r) => r.status === 'running').length, 3);
  assert.equal(store.stats().uniqueConflicts, 3);
  assert.equal(store.stats().insertWrites, 4); // 每次 begin 都尝试一次索引写
});

test('DB：commit 后并发/重放命中 done 并返回同一结果', async () => {
  const store = createDbUniqueStore({ io: microIo });
  await store.begin('k');
  await store.commit('k', { orderId: 'ord_1' });
  const r = await store.begin('k');
  assert.equal(r.status, 'done');
  assert.equal(r.orderId, 'ord_1');
  const poll = await store.poll('k');
  assert.equal(poll.state, 'done');
  assert.equal(poll.result.orderId, 'ord_1');
});

test('DB：fail 删除键，之后可重新 claim', async () => {
  const store = createDbUniqueStore({ io: microIo });
  await store.begin('k');
  await store.fail('k');
  assert.equal(store.size(), 0);
  assert.equal((await store.begin('k')).status, 'claimed');
});

test('DB：虚拟时钟下 TTL 内 done 命中，过期后重新 claim（唯一索引条件替换）', async () => {
  let t = 0;
  const store = createDbUniqueStore({ io: microIo, now: () => t, ttlMs: 100 });
  await store.begin('k');
  await store.commit('k', { orderId: 'ord_1' });
  t = 99;
  assert.equal((await store.begin('k')).status, 'done');
  t = 100; // expiresAt = 0 + 100，严格大于才算新鲜
  assert.equal((await store.begin('k')).status, 'claimed');
});

test('缓存 get/set 两段式：并发同键全部通过 miss 判定 -> 4 个 claimed（击穿重复）', async () => {
  const store = createCacheTtlStore({ mode: 'getset', io: microIo });
  const results = await Promise.all([0, 1, 2, 3].map(() => store.begin('k')));
  assert.equal(results.filter((r) => r.status === 'claimed').length, 4);
  assert.equal(store.stats().getsetClaims, 4);
  assert.ok(store.stats().gets >= 4);
});

test('缓存原子 NX：并发同键只有 1 个 claimed，其余 running', async () => {
  const store = createCacheTtlStore({ mode: 'nx', io: microIo });
  const results = await Promise.all([0, 1, 2, 3].map(() => store.begin('k')));
  assert.equal(results.filter((r) => r.status === 'claimed').length, 1);
  assert.equal(results.filter((r) => r.status === 'running').length, 3);
  assert.equal(store.stats().nxWins, 1);
  assert.equal(store.stats().nxFails, 3);
});

test('缓存：顺序重放命中 done', async () => {
  const store = createCacheTtlStore({ mode: 'nx', io: microIo });
  await store.begin('k');
  await store.commit('k', { orderId: 'ord_2' });
  assert.equal((await store.begin('k')).status, 'done');
});

test('缓存故障模型：flush（重启/击穿清空）后键丢失；DB flush 无效', async () => {
  const cache = createCacheTtlStore({ mode: 'nx', io: microIo });
  await cache.begin('k');
  await cache.commit('k', { orderId: 'ord_c' });
  assert.equal(cache.flush(), true);
  assert.equal(cache.stats().flushes, 1);
  assert.equal((await cache.begin('k')).status, 'claimed');

  const db = createDbUniqueStore({ io: microIo });
  await db.begin('k');
  await db.commit('k', { orderId: 'ord_d' });
  assert.equal(db.flush(), false);
  assert.equal((await db.begin('k')).status, 'done');
});

test('缓存淘汰：evictRandom 删掉一个键后该键重新 claim', async () => {
  const store = createCacheTtlStore({ mode: 'nx', io: microIo, rng: () => 0 });
  await store.begin('a');
  await store.begin('b');
  const evicted = store.evictRandom();
  assert.equal(evicted, 'a'); // rng=0 -> 第一个键
  assert.equal(await store.poll('a'), null);
  const pa = await store.begin('a');
  assert.equal(pa.status, 'claimed');
  const pb = await store.begin('b'); // b 从未完成，仍是 running
  assert.equal(pb.status, 'running');
  assert.equal((await store.poll('b')).state, 'running');
});
