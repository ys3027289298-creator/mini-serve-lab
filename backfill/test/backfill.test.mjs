
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sizeBatch,
  replicaTargetRate,
  batchIntervalMs,
  planMigration,
  createBackfill,
  runBenchmark,
  planFromBenchmark,
} from '../src/backfill.mjs';

test('批次大小由锁等待反解', () => {
  assert.equal(sizeBatch({ lockWaitMs: 50, perRowMs: 0.01 }), 5000);
});
test('批次至少一行', () => {
  assert.equal(sizeBatch({ lockWaitMs: 0.5, perRowMs: 10 }), 1);
});
test('非法输入被拒', () => {
  assert.throws(() => sizeBatch({ lockWaitMs: 0, perRowMs: 1 }), /bad lockWaitMs/);
  assert.throws(() => sizeBatch({ lockWaitMs: 1, perRowMs: 0 }), /bad perRowMs/);
});
test('单批锁时长恰好不超阈值', () => {
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, backfillRowMs: 0.01,
    lockWaitMs: 50, publishWindowMs: 2 * 3600 * 1000,
  });
  assert.equal(r.batchSize, 5000);
  assert.equal(r.lockMsPerBatch, 50);
  assert.equal(r.lockFits, true);
});
test('总耗时是批次数乘单批耗时', () => {
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, backfillRowMs: 0.01,
    lockWaitMs: 50, seekMsPerBatch: 5, publishWindowMs: 2 * 3600 * 1000,
  });
  assert.equal(r.batches, 16_000);
  assert.equal(r.backfillMs, 16_000 * 55);
  assert.equal(r.fitsWindow, true);
});
test('单连接回填装不下两小时窗口', () => {
  // 每行 1ms、锁等待 10ms -> 批 10 行、800 万批，单连接要跑约 22 小时
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, backfillRowMs: 1,
    lockWaitMs: 10, seekMsPerBatch: 0.5, publishWindowMs: 2 * 3600 * 1000,
  });
  assert.equal(r.batchSize, 10);
  assert.equal(r.batches, 8_000_000);
  assert.equal(r.fitsWindow, false);
  assert.ok(r.workersNeeded > 10 && r.workersNeeded < 13);
});
test('加速去锁后回填能装进窗口', () => {
  // 每行 10μs、锁等待 1s -> 批 10 万行，800 批，单连接约 13 分钟
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, backfillRowMs: 0.01,
    lockWaitMs: 1000, publishWindowMs: 7200 * 1000,
  });
  assert.equal(r.batchSize, 100_000);
  assert.equal(r.batches, 800);
  assert.equal(r.fitsWindow, true);
  assert.equal(r.workersNeeded, 1);
});
test('加可空列不重写', () => {
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, backfillRowMs: 0.01, lockWaitMs: 50, publishWindowMs: 7200 * 1000,
  });
  assert.deepEqual(r.steps.addNullable, { rewriteRows: 0, ioBytes: 0 });
});
test('旧引擎收紧非空会重写整表', () => {
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, writeAmplification: 3,
    backfillRowMs: 0.01, lockWaitMs: 50, publishWindowMs: 7200 * 1000,
  });
  assert.equal(r.steps.finalize.rewriteRows, 80_000_000);
  assert.equal(r.steps.finalize.ioBytes, 80_000_000 * 200 * 3);
});
test('新引擎加默认值走元数据', () => {
  const r = planMigration({
    rows: 80_000_000, rowBytes: 200, instantDefaultDDL: true,
    backfillRowMs: 0.01, lockWaitMs: 50, publishWindowMs: 7200 * 1000,
  });
  assert.equal(r.steps.finalize.ioBytes, 0);
});
test('空表不产生批次', () => {
  const r = planMigration({ rows: 0, rowBytes: 10, backfillRowMs: 1, lockWaitMs: 1, publishWindowMs: 1 });
  assert.equal(r.batches, 0);
  assert.equal(r.backfillMs, 0);
});
test('从库延迟未超阈值全速', () => {
  assert.equal(replicaTargetRate({ baseRowsPerSec: 100, lagMs: 10, lagThresholdMs: 30 }), 100);
});
test('从库延迟超阈值按比例降速', () => {
  assert.equal(replicaTargetRate({ baseRowsPerSec: 100, lagMs: 60, lagThresholdMs: 30 }), 50);
});
test('批间隔由批次与速率换算', () => {
  assert.equal(batchIntervalMs({ batchSize: 1000, rowsPerSec: 500 }), 2000);
});

function memoryStore() {
  const map = new Map();
  return { map, set(k, v) { map.set(k, v); }, get(k) { return map.get(k); }, has: (k) => map.has(k) };
}
function source(rows) {
  return (from, to) => rows.filter((r) => r.key >= from && r.key <= to).map((r) => ({ ...r }));
}
const derive = (r) => r.a + r.b;

test('分批推进到位点', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ key: i + 1, a: i, b: 1 }));
  const store = memoryStore();
  const bf = createBackfill({ maxKey: 10, batchSize: 3, derive, fetch: source(rows), store, lockWaitMs: 100, perRowMs: 1 });
  const r = bf.runBatch();
  assert.deepEqual([r.from, r.to, r.rows], [1, 3, 3]);
  assert.equal(bf.position, 3);
  assert.equal(store.get(1), 1);
});
test('跑到末尾标记完成且不越界', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ key: i + 1, a: i, b: 1 }));
  const store = memoryStore();
  const bf = createBackfill({ maxKey: 10, batchSize: 3, derive, fetch: source(rows), store, lockWaitMs: 100, perRowMs: 1 });
  assert.equal(bf.runBatch().to, 3);
  assert.equal(bf.runBatch().to, 6);
  assert.equal(bf.runBatch().to, 9);
  const last = bf.runBatch();
  assert.deepEqual([last.to, last.rows], [10, 1]);
  assert.deepEqual(bf.runBatch(), { ok: true, done: true, rows: 0, from: 10 });
});
test('显式位点续跑不重复', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ key: i + 1, a: i, b: 1 }));
  const store = memoryStore();
  const bf = createBackfill({
    maxKey: 10, batchSize: 3, derive, fetch: source(rows), store,
    lockWaitMs: 100, perRowMs: 1, resumeFrom: 6,
  });
  assert.equal(bf.position, 6);
  bf.runBatch();
  assert.equal(bf.position, 9);
});
test('位点表落盘后另起进程继续跑', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ key: i + 1, a: i, b: 1 }));
  const store = memoryStore();
  let saved = null;
  const watermark = { get: () => saved, set: (v) => { saved = v; } };
  const mk = () => createBackfill({
    maxKey: 10, batchSize: 3, derive, fetch: source(rows), store,
    watermark, lockWaitMs: 100, perRowMs: 1,
  });
  mk().runBatch();
  assert.equal(saved, 3);
  const next = mk();
  assert.equal(next.position, 3);
  next.runBatch();
  assert.equal(saved, 6);
});
test('位点表写入失败时本批不推进', () => {
  const rows = [{ key: 1, a: 1, b: 1 }, { key: 2, a: 2, b: 2 }];
  const store = memoryStore();
  const bf = createBackfill({
    maxKey: 2, batchSize: 2, derive, fetch: source(rows), store,
    watermark: { get: () => 0, set() { throw new Error('db down'); } },
    lockWaitMs: 10, perRowMs: 1,
  });
  assert.throws(() => bf.runBatch(), /db down/);
  assert.equal(bf.position, 0);
  assert.equal(bf.stats().failedAttempts, 1);
});
test('同一批回填两次结果相同', () => {
  const rows = [{ key: 1, a: 2, b: 3 }, { key: 2, a: 4, b: 5 }];
  const store = memoryStore();
  const bf = createBackfill({ maxKey: 2, batchSize: 2, derive, fetch: source(rows), store, lockWaitMs: 10, perRowMs: 1 });
  bf.runBatch();
  const snapshot = new Map(store.map);
  const again = createBackfill({ maxKey: 2, batchSize: 2, derive, fetch: source(rows), store, lockWaitMs: 10, perRowMs: 1 });
  again.runBatch();
  assert.deepEqual([...snapshot], [...store.map]);
});
test('失败批次位点不前进', () => {
  const store = memoryStore();
  const badFetch = () => [{ key: 5, a: 1, b: 1 }];
  const bf = createBackfill({ maxKey: 10, batchSize: 3, derive, fetch: badFetch, store, lockWaitMs: 100, perRowMs: 1 });
  assert.throws(() => bf.runBatch(), /out of range/);
  assert.equal(bf.position, 0);
  assert.equal(bf.stats().failedAttempts, 1);
});
test('延迟达到阈值停止回填，回落后恢复', () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ key: i + 1, a: i, b: 1 }));
  const store = memoryStore();
  const bf = createBackfill({
    maxKey: 4, batchSize: 2, derive, fetch: source(rows), store,
    lockWaitMs: 100, perRowMs: 1, lagThresholdMs: 30,
  });
  bf.reportLag(40);
  assert.deepEqual(bf.runBatch(), { ok: false, reason: 'lag', position: 0 });
  bf.reportLag(10);
  assert.equal(bf.runBatch().ok, true);
  assert.equal(bf.position, 2);
});
test('按延迟反推目标速率', () => {
  const bf = createBackfill({
    maxKey: 4, batchSize: 2, derive, fetch: () => [], store: memoryStore(),
    lockWaitMs: 100, perRowMs: 1, lagThresholdMs: 30,
  });
  bf.reportLag(90);
  assert.equal(bf.targetRate(300), 100);
});
test('超锁预算的批次被拒', () => {
  assert.throws(() => createBackfill({
    maxKey: 10, batchSize: 6000, derive, fetch: () => [], store: memoryStore(),
    lockWaitMs: 50, perRowMs: 0.01,
  }), /lock budget/);
});
test('进度按位点算百分比', () => {
  const bf = createBackfill({ maxKey: 100, batchSize: 10, derive, fetch: () => [], store: memoryStore(), lockWaitMs: 100, perRowMs: 1 });
  assert.equal(bf.progress().percent, 0);
  bf.runBatch();
  assert.equal(bf.progress().percent, 10);
});
test('默认取数基准可测', () => {
  const b = runBenchmark({ rows: 80_000, batchSize: 1000 });
  assert.equal(b.batches, 80);
  assert.ok(b.scanMsPerBatch >= 0);
});
test('基准结果并回计划', () => {
  const b = runBenchmark({ rows: 80_000, batchSize: 1000 });
  const p = planFromBenchmark(b, { perRowMs: 0.01, lockWaitMs: 50, publishWindowMs: 7200 * 1000, rowBytes: 200 });
  assert.equal(p.batchSize, 5000);
  assert.equal(p.rows, 80_000);
  assert.equal(p.measured.batches, 80);
});
