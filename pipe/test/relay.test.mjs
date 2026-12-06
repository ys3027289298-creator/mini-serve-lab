
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRelay, pickWatermarks, isCloseable } from '../src/relay.mjs';
import { createSpoolRelay } from '../src/spool.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const digest = (buf) => createHash('sha256').update(buf).digest('hex');

test('高水位默认取容量一半', () => {
  assert.deepEqual(pickWatermarks(16), { high: 8, low: 4 });
});
test('容量为 1 也能定出合法水位', () => {
  assert.deepEqual(pickWatermarks(1), { high: 1, low: 0 });
});
test('非法容量与水位直接报错', () => {
  assert.throws(() => pickWatermarks(0));
  assert.throws(() => pickWatermarks(8, { high: 9 }));
  assert.throws(() => pickWatermarks(8, { high: 4, low: 4 }));
});
test('关闭判定：缓冲为空且下游确认，缺一不可', () => {
  assert.equal(isCloseable({ ended: true, buffered: 0, inFlight: 0 }), true);
  assert.equal(isCloseable({ ended: false, buffered: 0, inFlight: 0 }), false);
  assert.equal(isCloseable({ ended: true, buffered: 1, inFlight: 0 }), false);
  assert.equal(isCloseable({ ended: true, buffered: 0, inFlight: 1 }), false);
});

test('截断回归：上游 end 后下游慢消费，最后一块不丢', async () => {
  const relay = createRelay({ capacity: 64 });
  const got = [];
  const done = (async () => {
    for (;;) {
      const item = relay.read();
      if (item) { await sleep(5); got.push(item.data); relay.ack(item.id); }
      else if (relay.state.closed) break;
      else await relay.waitReadable();
    }
  })();
  for (const c of ['a-', 'b-', 'last-chunk']) await relay.write(c);
  const closing = relay.end();   // 上游立刻关掉
  assert.equal(relay.state.closed, false); // 下游还没消费，不能真关
  await closing;
  await done;
  assert.equal(Buffer.concat(got).toString(), 'a-b-last-chunk');
});

test('背压：越过容量一半发 pause，降到低水位发 resume', () => {
  const relay = createRelay({ capacity: 16 }); // high=8 low=4
  const events = [];
  relay.on('pause', () => events.push('pause'));
  relay.on('resume', () => events.push('resume'));
  relay.write(Buffer.alloc(8));
  assert.equal(relay.state.paused, true);
  assert.deepEqual(events, ['pause']);
  const item = relay.read();
  relay.ack(item.id);          // held 0 <= low 4
  assert.equal(relay.state.paused, false);
  assert.deepEqual(events, ['pause', 'resume']);
});

test('迟滞区间内不反复发信号', () => {
  const relay = createRelay({ capacity: 20, highWatermark: 10, lowWatermark: 4 });
  relay.write(Buffer.alloc(5));
  relay.write(Buffer.alloc(5));   // held=10，越过 high 进入暂停
  let resumes = 0;
  relay.on('resume', () => resumes++);
  const a = relay.read();
  relay.ack(a.id);            // held=5，落在 (4, 10) 迟滞带，保持暂停
  assert.equal(relay.state.paused, true);
  assert.equal(resumes, 0);
  const b = relay.read();
  relay.ack(b.id);            // held=0 <= low 4，恢复
  assert.equal(relay.state.paused, false);
  assert.equal(resumes, 1);
});

test('硬容量：生产者不守信号也写不爆内存', async () => {
  const capacity = 64;
  const relay = createRelay({ capacity });
  let maxSeen = 0;
  const producer = (async () => {
    for (let i = 0; i < 40; i++) {
      await relay.write(Buffer.alloc(16));
      maxSeen = Math.max(maxSeen, relay.state.buffered);
    }
    relay.end();
  })();
  for (;;) {
    const item = relay.read();
    if (item) { await sleep(2); relay.ack(item.id); }
    else if (relay.state.closed) break;
    else await relay.waitReadable();
  }
  await producer;
  assert.ok(maxSeen <= capacity, `峰值 ${maxSeen} 超过容量 ${capacity}`);
  assert.ok(relay.state.peakBuffered <= capacity);
});

test('空缓冲可容纳超过容量的单块', async () => {
  const relay = createRelay({ capacity: 8 });
  await relay.write(Buffer.alloc(32));
  assert.equal(relay.state.buffered, 32);
  const item = relay.read();
  relay.ack(item.id);
  await relay.end();
  assert.equal(relay.state.closed, true);
});

test('waitDrain：暂停期间挂起，恢复后放行', async () => {
  const relay = createRelay({ capacity: 16 }); // high=8 low=4
  await relay.write(Buffer.alloc(8));          // paused
  let resolved = false;
  const drain = relay.waitDrain().then(() => { resolved = true; });
  await sleep(1);
  assert.equal(resolved, false);               // 还在暂停，不能放行
  const item = relay.read();
  relay.ack(item.id);                          // held=0 <= low，恢复
  await drain;
  assert.equal(resolved, true);
  assert.equal(relay.state.paused, false);
});

test('未暂停时 waitDrain 立即兑现', async () => {
  const relay = createRelay({ capacity: 16 });
  let resolved = false;
  await relay.waitDrain().then(() => { resolved = true; });
  assert.equal(resolved, true);
});

test('保序：并发写按调用先后排队', async () => {
  const relay = createRelay({ capacity: 4 });
  const writes = [];
  for (let i = 0; i < 6; i++) writes.push(relay.write(Buffer.from(String(i))));
  const consumer = (async () => {
    const order = [];
    for (;;) {
      const item = relay.read();
      if (item) { await sleep(2); order.push(Number(item.data.toString())); relay.ack(item.id); }
      else if (relay.state.closed) break;
      else await relay.waitReadable();
    }
    return order;
  })();
  await Promise.all(writes);
  await relay.end();
  assert.deepEqual(await consumer, [0, 1, 2, 3, 4, 5]);
});

test('同一段流转发两次，字节数与摘要完全一致', async () => {
  const payload = Buffer.alloc(100 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const run = async () => {
    const relay = createRelay({ capacity: 4096 });
    const task = relay.pipeTo(async () => {});
    for (let off = 0; off < payload.length; off += 777) {
      await relay.write(payload.subarray(off, Math.min(off + 777, payload.length)));
    }
    await relay.end();
    return task;
  };
  const [r1, r2] = await Promise.all([run(), run()]);
  assert.equal(r1.bytes, payload.length);
  assert.equal(r2.bytes, payload.length);
  assert.equal(r1.digest, digest(payload));
  assert.equal(r1.digest, r2.digest);
});

test('destroy 唤醒等待中的写，读侧收尾不挂死', async () => {
  const relay = createRelay({ capacity: 4 });
  await relay.write(Buffer.alloc(4));
  const blocked = relay.write(Buffer.alloc(5)); // held 非空且超容量，必然进等待
  relay.destroy(new Error('boom'));
  await assert.rejects(blocked, /boom/);
  await assert.rejects(relay.whenClosed(), /boom/);
  assert.equal(relay.state.closed, true);
  await relay.waitReadable(); // 立即返回
});

test('end 之后再写直接报错', async () => {
  const relay = createRelay({ capacity: 8 });
  await relay.end();
  await assert.rejects(relay.write('x'));
});

test('落盘方案：无背压不阻塞，完整性与源一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spool-test-'));
  try {
    const spool = await createSpoolRelay({ spoolDir: dir });
    const payload = Buffer.alloc(64 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 253;
    for (let off = 0; off < payload.length; off += 1024) {
      await spool.write(payload.subarray(off, off + 1024)); // 永远立刻兑现
    }
    assert.ok(spool.state.peakDisk >= payload.length); // 消费前采样峰值
    const task = spool.pipeTo(async () => {}); // 先启动消费，再声明结束
    await spool.end();
    const r = await task;
    assert.equal(r.bytes, payload.length);
    assert.equal(r.digest, digest(payload));
    assert.equal(readdirSync(dir).length, 0); // ack 后文件清理干净
    assert.equal(spool.state.diskUsed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('两种方案转发同一段流给出同样的完整性', async () => {
  const payload = Buffer.from('the quick brown fox '.repeat(500));
  const sink = async () => {};
  const r1 = createRelay({ capacity: 256 });
  const t1 = r1.pipeTo(sink);
  for (let off = 0; off < payload.length; off += 64) await r1.write(payload.subarray(off, off + 64));
  await r1.end();

  const dir = mkdtempSync(join(tmpdir(), 'spool-cmp-'));
  try {
    const r2 = await createSpoolRelay({ spoolDir: dir });
    const t2 = r2.pipeTo(sink);
    for (let off = 0; off < payload.length; off += 64) await r2.write(payload.subarray(off, off + 64));
    await r2.end();
    const [a, b] = await Promise.all([t1, t2]);
    assert.equal(a.bytes, b.bytes);
    assert.equal(a.digest, b.digest);
    assert.equal(a.digest, digest(payload));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
