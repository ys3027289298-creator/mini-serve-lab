
// 大表加字段：三步迁移、分批回填、位点续跑、从库延迟降速
const hrNow = () => Number(process.hrtime.bigint()) / 1e6;

function needNumber(name, v, { min = 0, allowZero = false } = {}) {
  if (!Number.isFinite(v) || (!allowZero && v <= min) || (allowZero && v < min)) {
    throw new Error('bad ' + name);
  }
}
function needInt(name, v, min) {
  if (!Number.isInteger(v) || v < min) throw new Error('bad ' + name);
}

// 批次反解：批次行数 × 单行回填耗时 ≤ 锁等待阈值
export function sizeBatch({ lockWaitMs, perRowMs }) {
  needNumber('lockWaitMs', lockWaitMs);
  needNumber('perRowMs', perRowMs);
  return Math.max(1, Math.floor(lockWaitMs / perRowMs));
}

// 从库延迟反推速率：延迟超过阈值后按 阈值/延迟 等比例降速
export function replicaTargetRate({ baseRowsPerSec, lagMs, lagThresholdMs }) {
  needNumber('baseRowsPerSec', baseRowsPerSec);
  needNumber('lagThresholdMs', lagThresholdMs);
  needNumber('lagMs', lagMs, { allowZero: true });
  if (lagMs <= lagThresholdMs) return baseRowsPerSec;
  return baseRowsPerSec * (lagThresholdMs / lagMs);
}

// 把目标速率摊到批与批之间：批次行数 / 每秒行数 = 每批间隔
export function batchIntervalMs({ batchSize, rowsPerSec }) {
  needInt('batchSize', batchSize, 1);
  needNumber('rowsPerSec', rowsPerSec);
  return (batchSize / rowsPerSec) * 1000;
}

// 三步迁移的总账：加列、回填、收约束，分别算重写量、锁时长、窗口占用
export function planMigration({
  rows,
  rowBytes,
  writeAmplification = 3,
  backfillRowMs,
  lockWaitMs,
  seekMsPerBatch = 0,
  publishWindowMs,
  instantDefaultDDL = false,
} = {}) {
  needInt('rows', rows, 0);
  needNumber('rowBytes', rowBytes);
  needNumber('writeAmplification', writeAmplification, { min: 1 });
  needNumber('backfillRowMs', backfillRowMs);
  needNumber('lockWaitMs', lockWaitMs);
  needNumber('seekMsPerBatch', seekMsPerBatch, { allowZero: true });
  needNumber('publishWindowMs', publishWindowMs);

  const batchSize = sizeBatch({ lockWaitMs, perRowMs: backfillRowMs });
  const lockMsPerBatch = batchSize * backfillRowMs;
  const batches = rows === 0 ? 0 : Math.ceil(rows / batchSize);
  const backfillMs = batches * (lockMsPerBatch + seekMsPerBatch);
  const ioBytesPerPass = rows * rowBytes * writeAmplification;
  const rowsPerSec = 1000 / backfillRowMs;
  const windowSec = publishWindowMs / 1000;
  const requiredRowsPerSec = rows / windowSec;
  const workersNeeded = requiredRowsPerSec === 0 ? 0 : Math.ceil(requiredRowsPerSec / rowsPerSec);

  // 加可空列不重写；收紧非空+默认值在旧引擎上会重写整表
  const finalize = instantDefaultDDL
    ? { rewriteRows: 0, ioBytes: 0 }
    : { rewriteRows: rows, ioBytes: ioBytesPerPass };

  return {
    batchSize,
    batches,
    lockMsPerBatch,
    lockFits: lockMsPerBatch <= lockWaitMs,
    backfillMs,
    fitsWindow: backfillMs <= publishWindowMs,
    rowsPerSec,
    requiredRowsPerSec,
    workersNeeded,
    ioBytesPerPass,
    steps: {
      addNullable: { rewriteRows: 0, ioBytes: 0 },
      backfill: { batchSize, batches, lockMsPerBatch, ms: backfillMs },
      finalize,
    },
  };
}

// 分批回填引擎：位点只在一整批写完后推进，失败可重跑，延迟超阈值就暂停
export function createBackfill({
  maxKey,
  batchSize,
  derive,
  fetch,
  store,
  watermark = null,
  lockWaitMs,
  perRowMs,
  lagThresholdMs = Infinity,
  resumeFrom,
  now = hrNow,
} = {}) {
  needInt('maxKey', maxKey, 0);
  needInt('batchSize', batchSize, 1);
  if (typeof derive !== 'function') throw new Error('bad derive');
  if (typeof fetch !== 'function') throw new Error('bad fetch');
  if (!store || typeof store.set !== 'function') throw new Error('bad store');
  if (watermark && (typeof watermark.get !== 'function' || typeof watermark.set !== 'function')) {
    throw new Error('bad watermark');
  }
  needNumber('lockWaitMs', lockWaitMs);
  needNumber('perRowMs', perRowMs);
  if (lagThresholdMs !== Infinity) needNumber('lagThresholdMs', lagThresholdMs);
  // 优先显式位点，其次位点表，最后从头开始
  const start = resumeFrom ?? (watermark ? watermark.get() ?? 0 : 0);
  needInt('resumeFrom', start, 0);
  if (start > maxKey) throw new Error('bad resumeFrom');

  const maxBatch = sizeBatch({ lockWaitMs, perRowMs });
  if (batchSize > maxBatch) throw new Error('batchSize exceeds lock budget: ' + maxBatch);

  let position = start;
  let lagMs = 0;
  let paused = false;
  const stats = { batches: 0, rows: 0, failedAttempts: 0, totalMs: 0 };

  function fetchRows(from, to) {
    const rows = fetch(from, to);
    if (!Array.isArray(rows)) throw new Error('bad fetch result');
    return rows;
  }

  return {
    get position() { return position; },
    get lagMs() { return lagMs; },
    get paused() { return paused; },
    stats() { return { ...stats, position, lagMs, paused }; },
    progress() {
      return { position, maxKey, percent: maxKey === 0 ? 100 : (position / maxKey) * 100 };
    },
    // 监控侧把从库延迟打进来；到达阈值就暂停回填，延迟回落再恢复
    reportLag(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw new Error('bad lagMs');
      lagMs = ms;
      paused = ms >= lagThresholdMs;
    },
    targetRate(baseRowsPerSec) {
      return replicaTargetRate({ baseRowsPerSec, lagMs, lagThresholdMs });
    },
    runBatch() {
      if (paused) return { ok: false, reason: 'lag', position };
      if (position >= maxKey) return { ok: true, done: true, rows: 0, from: position };
      const from = position + 1;
      const to = Math.min(position + batchSize, maxKey);
      const t0 = now();
      let written = 0;
      try {
        for (const row of fetchRows(from, to)) {
          if (!row || !Number.isInteger(row.key)) throw new Error('row missing key');
          if (row.key < from || row.key > to) throw new Error('row key out of range');
          store.set(row.key, derive(row));
          written++;
        }
      } catch (err) {
        // 半批已写的行不回退；位点不动，重跑整批，derive 只读来源列所以结果不变
        stats.failedAttempts++;
        throw err;
      }
      const ms = Math.max(now() - t0, 0);
      // 先落位点再推进：位点写失败就本批不前进，重跑整批结果不变
      if (watermark) {
        try {
          watermark.set(to);
        } catch (err) {
          stats.failedAttempts++;
          throw err;
        }
      }
      position = to;
      stats.batches++;
      stats.rows += written;
      stats.totalMs += ms;
      return { ok: true, from, to, rows: written, ms };
    },
  };
}

// 驱动侧基准：只量取数+逐行下发的开销，数据库写耗时由调用方按 perRowMs 注入
export function runBenchmark({ rows, batchSize, fetch, derive = (r) => r.key, now = hrNow } = {}) {
  needInt('rows', rows, 1);
  needInt('batchSize', batchSize, 1);
  const scanFetch = fetch ?? ((from, to) => {
    const out = new Array(to - from + 1);
    for (let k = from; k <= to; k++) out[k - from] = { key: k, src: k };
    return out;
  });
  let scanMs = 0;
  let fetchCalls = 0;
  const countedFetch = (from, to) => {
    const t = now();
    const r = scanFetch(from, to);
    scanMs += now() - t;
    fetchCalls++;
    return r;
  };
  const bf = createBackfill({
    maxKey: rows,
    batchSize,
    derive,
    fetch: countedFetch,
    store: { set() {} },
    lockWaitMs: batchSize,
    perRowMs: 1,
    now,
  });
  const t0 = now();
  let res = bf.runBatch();
  while (res.ok && !res.done) res = bf.runBatch();
  const elapsedMs = now() - t0;
  const done = bf.stats();
  return {
    rows,
    batchSize,
    batches: done.batches,
    elapsedMs,
    rowsPerSec: elapsedMs > 0 ? rows / (elapsedMs / 1000) : null,
    scanMsPerBatch: fetchCalls === 0 ? 0 : scanMs / fetchCalls,
  };
}

// 把基准里的取数开销并入计划：批次大小仍按数据库单行耗时反解
export function planFromBenchmark(bench, {
  perRowMs,
  lockWaitMs,
  publishWindowMs,
  rowBytes,
  writeAmplification = 3,
  rows = bench?.rows,
  instantDefaultDDL = false,
} = {}) {
  if (!bench || !Number.isInteger(bench.batches)) throw new Error('bad bench');
  if (!Number.isFinite(bench.scanMsPerBatch)) throw new Error('bad bench scanMsPerBatch');
  return {
    rows,
    ...planMigration({
      rows,
      rowBytes,
      writeAmplification,
      backfillRowMs: perRowMs,
      lockWaitMs,
      seekMsPerBatch: bench.scanMsPerBatch,
      publishWindowMs,
      instantDefaultDDL,
    }),
    measured: {
      batchSizeUsed: bench.batchSize,
      batches: bench.batches,
      driverRowsPerSec: bench.rowsPerSec,
      seekMsPerBatch: bench.scanMsPerBatch,
    },
  };
}
