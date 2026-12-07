// 全局健康门（事故前做法的形式化对照实现）。
// 全舰队共用一个统计桶：任一时刻桶内失败实例的去重数达到绝对阈值
// （事故配置 failThreshold = 3，对应 20 实例的 15%）就触发全局熔断，
// 所有可用区一起被切断；恢复只探一个固定实例，探通即整体关闭。
// 与 zoned.mjs 使用同一套固定锚点窗口，保证两种做法在同一数据、
// 同一窗口口径下比较；差异只在“按全局绝对数判定”还是“按分区比例判定”。

import { bucketStart, emptyBucketStat, addObservation } from './window.mjs';

export const GLOBAL_DEFAULTS = {
  windowMs: 30_000,
  anchor: 0,
  failThreshold: 3, // 事故阈值：3 个实例失败 → 全局熔断
  probeConfirmRounds: 1, // 单点探针探通一次即恢复（事故行为）
  probeInstance: null, // 默认探注册表排序第一的实例（事故中恰好是恢复最快的 a-1）
  scope: '*',
};

export function resolveInstances(options = {}) {
  if (Array.isArray(options.instances)) return [...options.instances].map(String).sort();
  if (options.zones) {
    const ids = [];
    for (const [zone, idsInZone] of Object.entries(options.zones)) {
      if (Array.isArray(idsInZone)) ids.push(...idsInZone.map(String));
      else for (let i = 1; i <= idsInZone; i += 1) ids.push(`${zone}-${i}`);
    }
    return ids.sort();
  }
  if (options.zoneSizes) {
    const ids = [];
    for (const [zone, n] of Object.entries(options.zoneSizes)) {
      for (let i = 1; i <= n; i += 1) ids.push(`${zone}-${i}`);
    }
    return ids.sort();
  }
  throw new Error('createGlobalBreaker 需要 instances / zones / zoneSizes 之一');
}

export function createGlobalBreaker(options = {}) {
  const cfg = { ...GLOBAL_DEFAULTS, ...options };
  const instances = resolveInstances(options);
  const probeInstance = cfg.probeInstance ?? instances[0] ?? null;
  const st = { status: 'closed', streak: 0, openedAt: null, closedAt: null };
  const trace = [];
  let currentBucket = null;
  let bucketStat = emptyBucketStat();

  function roll(t) {
    const b = bucketStart(t, cfg.windowMs, cfg.anchor);
    if (b !== currentBucket) {
      currentBucket = b;
      bucketStat = emptyBucketStat();
    }
    return b;
  }

  // 全局口径不分区：所有区的观测都并入同一个桶。
  function record(event) {
    if (!event || typeof event.t !== 'number' || !Number.isFinite(event.t)) throw new TypeError('record 需要有限数字 event.t');
    roll(event.t);
    addObservation(bucketStat, event);
  }

  function evaluate(t) {
    roll(t);
    if (st.status !== 'closed') return [];
    const failed = bucketStat.failed.size;
    if (failed >= cfg.failThreshold) {
      st.status = 'open';
      st.openedAt = t;
      st.streak = 0;
      const d = {
        t, action: 'open', scope: cfg.scope, bucket: currentBucket,
        failed, threshold: cfg.failThreshold, fleet: instances.length,
      };
      trace.push(d);
      return [d];
    }
    return [];
  }

  // 与旧 gate.probe(state, ok, need) 相同的语义：只看那一个探针实例，
  // 成功累加连续轮数，失败清零，达标即整体关闭。
  function probeRound(at, results) {
    if (st.status !== 'open') return { t: at, action: 'noop', status: st.status };
    const hit = (results ?? []).find((r) => r && r.instance != null && String(r.instance) === String(probeInstance));
    const ok = hit ? hit.ok === true : false;
    const n = ok ? st.streak + 1 : 0;
    st.streak = n;
    if (n >= cfg.probeConfirmRounds) {
      st.status = 'closed';
      st.closedAt = at;
      const d = { t: at, action: 'close', probeInstance, probeOk: ok, streak: n };
      trace.push(d);
      return d;
    }
    const d = { t: at, action: ok ? 'probe-confirm' : 'probe-fail', probeInstance, probeOk: ok, streak: n };
    trace.push(d);
    return d;
  }

  function snapshot() {
    return { ...st, fleet: instances.length, instances, probeInstance, failedInBucket: bucketStat.failed.size, bucket: currentBucket };
  }

  return { config: cfg, instances, probeInstance, record, evaluate, probeRound, snapshot, trace };
}
