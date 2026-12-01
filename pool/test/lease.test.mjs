
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPool } from '../src/pool.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('租期内不回收，超出租期被 reap 强制回收并告警', async () => {
  const c = clock();
  const alerts = [];
  const p = createPool({ max: 1, leaseMs: 100, factory: () => ({}), now: c.now, onReclaim: (conn) => alerts.push(conn) });
  const a = await p.acquire();
  c.tick(100);
  assert.equal(p.reap(), 0); // 恰好等于租期不算超
  c.tick(1);
  assert.equal(p.reap(), 1);
  assert.equal(alerts.length, 1);
  assert.equal(p.stats.reclaimed, 1);
  assert.equal(p.stats.busy, 0);
});

test('被回收的连接迟到的 release 被拒', async () => {
  const c = clock();
  const p = createPool({ max: 1, leaseMs: 50, factory: () => ({}), now: c.now });
  const a = await p.acquire();
  c.tick(60);
  p.reap();
  assert.equal(p.release(a).reason, 'not_busy');
});

test('回收后腾名额，排队者拿到新建连接', async () => {
  const c = clock();
  const p = createPool({ max: 1, leaseMs: 50, factory: () => ({}), now: c.now });
  const a = await p.acquire();
  let got = null;
  const pending = p.acquire().then((conn) => { got = conn; });
  c.tick(60);
  assert.equal(p.reap(), 1);
  await pending;
  assert.ok(got !== null && got !== a);
  assert.equal(p.stats.created, 2);
});

test('长事务持有多条语句不按语句误杀，只按借出总时长', async () => {
  const c = clock();
  const p = createPool({ max: 1, leaseMs: 1000, factory: () => ({}), now: c.now });
  const a = await p.acquire();
  // 一个事务里跑十几条语句，每条 50ms，总时长 650ms < 租期
  for (let i = 0; i < 13; i++) { c.tick(50); assert.equal(p.reap(), 0); }
  assert.equal(p.stats.busy, 1);
  p.release(a);
});

test('同样的负载重放两次，回收次数相同', async () => {
  const run = () => {
    const c = clock();
    const p = createPool({ max: 2, leaseMs: 100, factory: () => ({}), now: c.now });
    // 固定脚本：借、占、还、收割的确定序列
    const script = [
      ['acquire'], ['acquire'], ['tick', 30], ['acquire'], // 第三个排队
      ['tick', 80], ['reap'],                              // 两个占用超租期
      ['tick', 10], ['reap'],
    ];
    const go = async () => {
      const held = [];
      const pending = [];
      for (const [op, ms] of script) {
        if (op === 'tick') c.tick(ms);
        else if (op === 'reap') p.reap();
        else if (op === 'acquire') pending.push(p.acquire().then((conn) => held.push(conn)));
      }
      await Promise.all(pending);
      for (const conn of held) p.release(conn);
      return p.stats.reclaimed;
    };
    return go();
  };
  const [r1, r2] = [await run(), await run()];
  assert.equal(r1, r2);
  assert.equal(r1, 2);
});
