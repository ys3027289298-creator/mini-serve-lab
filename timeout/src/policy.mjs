
// 超时阈值：每个接口按自己的耗时分布定阈值，公式是 p99 × 安全系数。
// 固定阈值会让「本来就慢」的接口被误判成超时，也会让快接口白等。
export const DEFAULT_SAFETY_FACTOR = 1.5;
export const DEFAULT_ROUND_TO_MS = 100;
export const THRESHOLD_MAX_TOLERANCE = 0.2; // 两成

// 分位数：经验分布，线性插值（R-7）。空数组或非法 q 直接报错。
export function percentile(values, q) {
  if (!values || typeof values.length !== 'number' || values.length === 0) {
    throw new RangeError('values 不能为空');
  }
  if (!(q >= 0 && q <= 1)) throw new RangeError('q 必须在 [0, 1] 内');
  const xs = Array.from(values, Number).sort((a, b) => a - b);
  for (const x of xs) {
    if (!Number.isFinite(x)) throw new RangeError('values 必须都是有限数字');
  }
  const pos = (xs.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

export function p99(values) {
  return percentile(values, 0.99);
}

export function relativeError(actual, reference) {
  if (!Number.isFinite(actual)) throw new RangeError('actual 必须是有限数字');
  if (!Number.isFinite(reference) || reference < 0) throw new RangeError('reference 必须是非负有限数字');
  if (reference === 0) return actual === 0 ? 0 : Infinity;
  return Math.abs(actual - reference) / reference;
}

export function withinTolerance(actual, reference, tolerance = THRESHOLD_MAX_TOLERANCE) {
  if (!(tolerance >= 0)) throw new RangeError('tolerance 不能为负');
  return relativeError(actual, reference) <= tolerance;
}

export function assertWithinTolerance(actual, reference, tolerance = THRESHOLD_MAX_TOLERANCE, label = '值') {
  const err = relativeError(actual, reference);
  if (!(err <= tolerance)) {
    throw new RangeError(`${label} ${actual} 相对 ${reference} 的误差 ${(err * 100).toFixed(2)}% 超过两成`);
  }
  return err;
}

// 单接口阈值 = 该接口 p99 × 安全系数，向上取整到 roundToMs。
// 取整本身也不得把误差推过 maxRelativeError，否则拒绝这组参数。
export function timeoutMsFor(p99Ms, {
  safetyFactor = DEFAULT_SAFETY_FACTOR,
  roundToMs = DEFAULT_ROUND_TO_MS,
  maxRelativeError = THRESHOLD_MAX_TOLERANCE,
} = {}) {
  if (!Number.isFinite(p99Ms) || p99Ms <= 0) throw new RangeError('p99Ms 必须是正数');
  if (!Number.isFinite(safetyFactor) || safetyFactor <= 0) throw new RangeError('safetyFactor 必须是正数');
  if (!Number.isFinite(roundToMs) || roundToMs <= 0) throw new RangeError('roundToMs 必须是正数');
  if (!(maxRelativeError >= 0)) throw new RangeError('maxRelativeError 不能为负');

  const exactMs = p99Ms * safetyFactor;
  const thresholdMs = Math.ceil(exactMs / roundToMs) * roundToMs;
  const err = relativeError(thresholdMs, exactMs);
  if (!(err <= maxRelativeError)) {
    throw new RangeError(
      `取整到 ${roundToMs}ms 后阈值 ${thresholdMs}ms 相对精确值 ${exactMs}ms 的误差 ${(err * 100).toFixed(2)}% 超过两成`,
    );
  }
  return thresholdMs;
}

export function planEndpointThreshold(name, samples, options = {}) {
  const p99Ms = p99(samples);
  const thresholdMs = timeoutMsFor(p99Ms, options);
  const exactMs = p99Ms * (options.safetyFactor ?? DEFAULT_SAFETY_FACTOR);
  return {
    name,
    samples: samples.length,
    p99Ms,
    thresholdMs,
    exactMs,
    relativeError: relativeError(thresholdMs, exactMs),
  };
}

// 每个接口独立算，不做全局限阈值；相同输入必须得到相同输出。
export function planThresholds(endpointSamples, options = {}) {
  if (!endpointSamples || typeof endpointSamples !== 'object') {
    throw new TypeError('endpointSamples 必须是 { 接口名: 耗时样本 } 对象');
  }
  const out = {};
  for (const [name, samples] of Object.entries(endpointSamples)) {
    out[name] = planEndpointThreshold(name, samples, options);
  }
  return out;
}

// 超时发生时，调用耗时被截断在阈值处；放宽阈值会把原本被截断的长调用
// 计入真实耗时，平均耗时因此上升。这是「阈值松则真慢的请求拖得久」的量化口径。
export function meanObservedLatency(samples, thresholdMs) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
    throw new RangeError('samples 不能为空');
  }
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) throw new RangeError('thresholdMs 必须是非负数');
  let sum = 0;
  for (const x of samples) {
    const v = Number(x);
    if (!Number.isFinite(v)) throw new RangeError('samples 必须都是有限数字');
    sum += Math.min(v, thresholdMs);
  }
  return sum / samples.length;
}

export function exceedRate(samples, thresholdMs) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
    throw new RangeError('samples 不能为空');
  }
  if (!Number.isFinite(thresholdMs) || thresholdMs < 0) throw new RangeError('thresholdMs 必须是非负数');
  let n = 0;
  for (const x of samples) {
    if (Number(x) > thresholdMs) n++;
  }
  return n / samples.length;
}

// 固定阈值 vs 每接口阈值：同一批样本上算各自的超时率。
export function compareFixedToAdaptive(endpointSamples, {
  fixedMs = 3000,
  safetyFactor = DEFAULT_SAFETY_FACTOR,
  roundToMs = DEFAULT_ROUND_TO_MS,
  maxRelativeError = THRESHOLD_MAX_TOLERANCE,
} = {}) {
  if (!Number.isFinite(fixedMs) || fixedMs <= 0) throw new RangeError('fixedMs 必须是正数');
  const rows = Object.entries(endpointSamples).map(([name, samples]) => {
    const plan = planEndpointThreshold(name, samples, { safetyFactor, roundToMs, maxRelativeError });
    return {
      ...plan,
      count: samples.length,
      fixedTimeoutRate: exceedRate(samples, fixedMs),
      adaptiveTimeoutRate: exceedRate(samples, plan.thresholdMs),
    };
  });
  const count = rows.reduce((a, r) => a + r.count, 0);
  const fixedTimeouts = rows.reduce((a, r) => a + r.fixedTimeoutRate * r.count, 0);
  const adaptiveTimeouts = rows.reduce((a, r) => a + r.adaptiveTimeoutRate * r.count, 0);
  return {
    fixedMs,
    endpoints: rows,
    overall: {
      count,
      fixedTimeoutRate: fixedTimeouts / count,
      adaptiveTimeoutRate: adaptiveTimeouts / count,
    },
  };
}
