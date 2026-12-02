import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DnsCache } from '../src/dns-cache.mjs';

function clock(start = 0) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; }, set: (ms) => { t = ms; } };
}

function resolver(records = ['10.0.0.1']) {
  const calls = [];
  const resolve = async (host) => {
    calls.push(host);
    return records.map((ip) => `${host}:${ip}`);
  };
  return { resolve, calls };
}

test('默认刷新周期是 TTL 的 75%，且必须短于 TTL', () => {
  const c = clock();
  const { resolve } = resolver();
  const cache = new DnsCache({ ttlMs: 60_000, now: c.now, resolve });
  assert.equal(cache.refreshMs, 45_000);
  assert.throws(
    () => new DnsCache({ ttlMs: 60_000, refreshMs: 60_000, now: c.now, resolve }),
    /strictly shorter than ttlMs/,
  );
  assert.throws(() => new DnsCache({ ttlMs: 0, now: c.now, resolve }), RangeError);
  assert.throws(() => new DnsCache({ now: c.now }), TypeError);
});

test('预解析后在 TTL 内后台刷新，过期点前的请求全部命中缓存', async () => {
  const c = clock();
  const { resolve, calls } = resolver(['10.0.0.1']);
  const cache = new DnsCache({ ttlMs: 60_000, now: c.now, resolve });

  await cache.preload(['orders.example']);
  assert.deepEqual(cache.entries.get('orders.example').records, ['orders.example:10.0.0.1']);
  assert.equal(calls.length, 1);

  c.tick(45_000);
  assert.deepEqual(cache.dueHosts(), ['orders.example']);
  const refreshed = await cache.tick();
  assert.equal(refreshed.length, 1);
  assert.equal(cache.stats.refreshes, 1);
  assert.equal(cache.stats.backgroundRefreshes, 1);
  assert.equal(cache.entries.get('orders.example').expiresAt, 105_000);

  c.set(70_000); // 已超过原始 TTL 60s，但后台刷新把 TTL 顺延到 105s
  const records = await cache.lookup('orders.example');
  assert.deepEqual(records, ['orders.example:10.0.0.1']);
  assert.equal(cache.stats.hits, 1);
  assert.equal(cache.stats.misses, 0);
  assert.equal(calls.length, 2); // 只有预解析和后台刷新各一次
});

test('没有后台刷新时，TTL 过期后的下一次查询会重新解析', async () => {
  const c = clock();
  const { resolve, calls } = resolver();
  const cache = new DnsCache({ ttlMs: 60_000, refreshMs: 30_000, now: c.now, resolve });
  await cache.preload(['orders.example']);

  c.set(60_000); // 恰好到期：isFresh 使用严格小于
  assert.equal(cache.isFresh(cache.entries.get('orders.example')), false);
  const records = await cache.lookup('orders.example');
  assert.equal(records[0], 'orders.example:10.0.0.1');
  assert.equal(cache.stats.misses, 1);
  assert.equal(calls.length, 2);
});

test('后台刷新失败时保留旧记录并计数，不丢失已有缓存', async () => {
  const c = clock();
  let shouldFail = false;
  const resolve = async () => {
    if (shouldFail) throw new Error('dns unavailable');
    return ['orders.example:10.0.0.2'];
  };
  const cache = new DnsCache({ ttlMs: 60_000, refreshMs: 45_000, now: c.now, resolve });
  await cache.preload(['orders.example']);

  c.tick(45_000);
  shouldFail = true;
  await assert.rejects(cache.refresh('orders.example'), /dns unavailable/);
  assert.equal(cache.stats.refreshFailures, 1);
  assert.equal(cache.entries.get('orders.example').records[0], 'orders.example:10.0.0.2');
  assert.match(cache.entries.get('orders.example').lastRefreshError, /dns unavailable/);
});

test('同一虚拟时钟下重复 tick 的刷新计数确定', async () => {
  const c = clock(1_000);
  const { resolve } = resolver();
  const cache = new DnsCache({ ttlMs: 60_000, refreshMs: 45_000, now: c.now, resolve });
  await cache.preload(['a.example', 'b.example']);
  c.set(46_000);
  await cache.tick();
  await cache.tick(); // 刷新时间已顺延，同一时刻不应重复刷新
  assert.equal(cache.stats.refreshes, 2);
  assert.deepEqual(cache.dueHosts(), []);
});
