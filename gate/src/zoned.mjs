// 分区健康门（事故后的修正实现）。
// 1) 阈值按可用区比例：failed(本区本桶失败实例数) / size(本区实例数) >= ratioThreshold
//    才熔断该可用区；全局其他区继续承接流量。绝对数 3 在 20 实例 fleet 上是 15%，
//    但落在 6 实例的区里就是 50%——比例口径才反映真实的区可用性。
// 2) 恢复探针按比例：一轮探针覆盖并探通至少 ceil(probeRatio * 区实例数) 个实例
//    （默认 30%）才允许关闸；只探一个“恰好恢复最快”的实例会把冷启动中的其余
//    实例重新压垮，恢复动作本身变成第二轮故障。
// 3) 所有时间来自事件条目，窗口锚点固定，重放结果确定。

import { bucketStart, emptyBucketStat, addObservation } from './window.mjs';

export const ZONED_DEFAULTS = {
  windowMs: 30_000, // 统计窗口长度（毫秒）
  anchor: 0, // 固定锚点：桶边界对齐纪元，不随重放时刻变化
  ratioThreshold: 0.5, // 失败比例达到一半即熔断（“超过一半”按达到阈值实现，与 trip 的 >= 语义一致）
  probeRatio: 0.3, // 恢复探针至少覆盖该区三成实例
  probeConfirmRounds: 1, // 需要连续多少轮比例探针通过才关闭
};

// 把拓扑配置统一成 区id -> 排序后的实例 id 列表。
// 支持三种写法：
//   zones: { a: ['a-1', ...] }      （显式实例）
//   zoneSizes: { a: 6, b: 7 }       （按 `${区}-${序号}` 生成）
//   instances: ['a-1', ...]         （按首个 '-' 前的前缀归区）
export function resolveZones(options = {}) {
  const result = new Map();
  if (options.zones) {
    for (const [zone, ids] of Object.entries(options.zones)) {
      const list = Array.isArray(ids) ? [...ids].map(String) : Array.from({ length: ids }, (_, i) => `${zone}-${i + 1}`);
      result.set(zone, list.sort());
    }
    return result;
  }
  if (options.zoneSizes) {
    for (const [zone, n] of Object.entries(options.zoneSizes)) {
      result.set(zone, Array.from({ length: n }, (_, i) => `${zone}-${i + 1}`));
    }
    return result;
  }
  if (Array.isArray(options.instances)) {
    for (const raw of options.instances) {
      const id = String(raw);
      const zone = id.includes('-') ? id.slice(0, id.indexOf('-')) : '*';
      if (!result.has(zone)) result.set(zone, []);
      result.get(zone).push(id);
    }
    for (const ids of result.values()) ids.sort();
    return result;
  }
  throw new Error('createZonedBreaker 需要 zones / zoneSizes / instances 之一');
}

// 比例探针的纯判定。results 为一轮探针结果 [{ instance, ok }]（重复实例去重）。
// 要求：实际探到的不同实例数 >= required，且其中探通数 >= required。
// 即“至少探到该区 minRatio 比例的实例并且都通”这一口径的可判定版本
// （允许同轮内有失败样本，但通过数必须达到比例门槛；失败样本会让
//   healthy 数上不去，等价于该轮不通过）。
export function proportionalProbe({ size, results, minRatio = ZONED_DEFAULTS.probeRatio }) {
  const probed = new Set();
  const healthy = new Set();
  for (const r of results ?? []) {
    if (!r || r.instance == null) continue;
    const id = String(r.instance);
    probed.add(id);
    if (r.ok === true) healthy.add(id);
  }
  const required = Math.max(1, Math.ceil(minRatio * size));
  return {
    pass: probed.size >= required && healthy.size >= required,
    probed: probed.size,
    healthy: healthy.size,
    required,
    healthyRatio: size > 0 ? healthy.size / size : 0,
  };
}

// 确定性探针取样：先探本故障中失败过的实例（它们最可能还在冷启动），
// 再按字典序补齐到 required 个；不用随机数，重放取样完全一致。
export function selectProbeTargets({ zoneIds, failedIds = [], minRatio = ZONED_DEFAULTS.probeRatio }) {
  const zone = [...zoneIds].map(String).sort();
  const inZone = new Set(zone);
  const required = Math.max(1, Math.ceil(minRatio * zone.length));
  const failed = [...new Set((failedIds ?? []).map(String))].filter((id) => inZone.has(id)).sort();
  const rest = zone.filter((id) => !failed.includes(id));
  return [...failed, ...rest].slice(0, required);
}

export function createZonedBreaker(options = {}) {
  const cfg = { ...ZONED_DEFAULTS, ...options };
  const zones = resolveZones(options);
  const zoneIds = [...zones.keys()].sort();
  const state = new Map(zoneIds.map((z) => [z, { status: 'closed', streak: 0, openedAt: null, closedAt: null }]));
  const trace = [];
  let currentBucket = null;
  let bucketStats = new Map();

  function roll(t) {
    const b = bucketStart(t, cfg.windowMs, cfg.anchor);
    if (b !== currentBucket) {
      currentBucket = b;
      bucketStats = new Map();
    }
    return b;
  }

  function statFor(zone) {
    let s = bucketStats.get(zone);
    if (!s) {
      s = emptyBucketStat();
      bucketStats.set(zone, s);
    }
    return s;
  }

  // 录入一条请求观测：{ t, zone, instance, ok }，ok === false 表示超时失败。
  function record(event) {
    if (!event || typeof event.t !== 'number' || !Number.isFinite(event.t)) throw new TypeError('record 需要有限数字 event.t');
    roll(event.t);
    addObservation(statFor(event.zone ?? '*'), event);
  }

  // 在时刻 t 对所有仍闭合的区做比例判定，返回本次产生的 open 决策。
  function evaluate(t) {
    roll(t);
    const decisions = [];
    for (const zone of zoneIds) {
      const st = state.get(zone);
      if (st.status !== 'closed') continue; // 已熔断的区走探针恢复，不重复触发
      const size = zones.get(zone).length;
      const failed = statFor(zone).failed.size;
      const ratio = size > 0 ? failed / size : 0;
      if (ratio >= cfg.ratioThreshold) {
        st.status = 'open';
        st.openedAt = t;
        st.streak = 0;
        const d = {
          t, zone, action: 'open', bucket: currentBucket,
          failed, size, ratio, threshold: cfg.ratioThreshold,
        };
        trace.push(d);
        decisions.push(d);
      }
    }
    return decisions;
  }

  // 一轮恢复探针。results 为该轮对该区取样实例的探测结果。
  function probeRound(zone, at, results) {
    const st = state.get(zone);
    if (!st) throw new RangeError(`未知可用区: ${zone}`);
    if (st.status !== 'open') return { t: at, zone, action: 'noop', status: st.status };
    const size = zones.get(zone).length;
    const r = proportionalProbe({ size, results, minRatio: cfg.probeRatio });
    if (r.pass) {
      st.streak += 1;
      if (st.streak >= cfg.probeConfirmRounds) {
        st.status = 'closed';
        st.closedAt = at;
        const d = { t: at, zone, action: 'close', streak: st.streak, ...r };
        trace.push(d);
        return d;
      }
      const d = { t: at, zone, action: 'probe-confirm', streak: st.streak, need: cfg.probeConfirmRounds, ...r };
      trace.push(d);
      return d;
    }
    st.streak = 0;
    const d = { t: at, zone, action: 'probe-fail', streak: st.streak, ...r };
    trace.push(d);
    return d;
  }

  function snapshot() {
    const out = {};
    for (const z of zoneIds) {
      const st = state.get(z);
      const s = bucketStats.get(z);
      out[z] = {
        ...st,
        size: zones.get(z).length,
        instances: zones.get(z),
        failedInBucket: s ? s.failed.size : 0,
        bucket: currentBucket,
      };
    }
    return out;
  }

  return { config: cfg, zoneIds, zones, record, evaluate, probeRound, snapshot, trace };
}
