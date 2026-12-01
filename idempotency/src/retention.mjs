
// 结果保留时长规划。
//
// 题目给定的下界：客户端从发出请求到收到响应的最长时间（超时阈值 τ），
// 加上它决定重试之前的等待（退避基数 b），就是键必须覆盖的窗口：
//
//     W_low = τ + b
//
// 保留时长必须 >= 覆盖窗口，否则「重试时键已过期、又下一单」。
// 同时保留时长相对精确窗口的误差不得超过两成（见 RETENTION_MAX_TOLERANCE）。
//
// 若客户端按指数退避多次重试，窗口要按真实重试序列累加（retryArrivalWindow）；
// 本仓 retry 模块的 backoff 与线上策略共用同一套退避定义，避免两处公式漂移。
import { backoff } from '../../retry/src/retry.mjs';

export const RETENTION_MAX_TOLERANCE = 0.2; // 两成

function positiveNumber(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new RangeError(`${name} 必须是正数，收到 ${String(v)}`);
  }
  return v;
}

// 题目公式：超时阈值 + 退避基数（单次重发周期的下界窗口）。
export function retryCycleBound({ timeoutMs, backoffBaseMs }) {
  positiveNumber(timeoutMs, 'timeoutMs');
  if (typeof backoffBaseMs !== 'number' || !Number.isFinite(backoffBaseMs) || backoffBaseMs < 0) {
    throw new RangeError(`backoffBaseMs 必须是非负数，收到 ${String(backoffBaseMs)}`);
  }
  return timeoutMs + backoffBaseMs;
}

// 最后一次重试请求「到达服务端」的时刻（相对首次请求发出）。
// 第 i 次重试前，上一次尝试最多耗掉 timeoutMs，再等 backoff(i)；
// 抖动按正向上界 (1+jitter) 计入，得到保守覆盖窗口。
export function retryArrivalWindow({
  timeoutMs,
  attempts = 2,
  base = 1000,
  factor = 1,
  cap = Number.MAX_SAFE_INTEGER,
  jitter = 0,
} = {}) {
  positiveNumber(timeoutMs, 'timeoutMs');
  if (!Number.isInteger(attempts) || attempts < 1) throw new RangeError('attempts 必须是 >=1 的整数');
  if (jitter < 0 || jitter > 1) throw new RangeError('jitter 必须在 [0,1]');
  let elapsed = 0;
  for (let i = 0; i < attempts - 1; i++) {
    elapsed += timeoutMs;
    const wait = backoff(i, { base, factor, cap, jitter: 0 });
    elapsed += Math.round(wait * (1 + jitter));
  }
  return elapsed;
}

// 下单客户端的 canonical 重试/超时策略，报告与基准共用这一组数。
// 三条不经按钮的重发路径（超时重发、网关重试、刷新重提）在时间上都是
// 「首发 + 一次同键重发」，所以 attempts=2、固定退避 factor=1，
// 此时覆盖窗口恰好等于题目公式 τ + b。
export const ORDER_CLIENT_POLICY = Object.freeze({
  timeoutMs: 3000, // τ：请求发出到收到响应的最长时间（客户端超时阈值）
  backoffBaseMs: 1000, // b：决定重试前的等待基数
  attempts: 2, // 首发 + 1 次重发
  factor: 1, // 固定退避（若用指数，见 retryArrivalWindow 的多 attempt 算法）
  cap: 8000,
  jitter: 0,
  margin: 0.1, // 在精确窗口上留 10% 调度/时钟余量（<= 两成上限）
  roundToMs: 100, // 向上取整到 100ms，便于配置与观测
});

// 算出保留时长，并强制校验「误差不超过两成」。
// 返回的 toleranceError 是 ttl 相对精确覆盖窗口的偏高比例（余量+取整）。
export function planRetention(policy = ORDER_CLIENT_POLICY) {
  const {
    timeoutMs,
    backoffBaseMs,
    margin = 0.1,
    roundToMs = 100,
    attempts = 2,
    factor = 1,
    cap = Number.MAX_SAFE_INTEGER,
    jitter = 0,
  } = policy;

  if (typeof margin !== 'number' || margin < 0 || margin > RETENTION_MAX_TOLERANCE) {
    throw new RangeError(`margin 必须在 [0, ${RETENTION_MAX_TOLERANCE}] 内（两成约束）`);
  }
  if (!Number.isInteger(roundToMs) || roundToMs <= 0) throw new RangeError('roundToMs 必须是正整数');

  const lowerBoundMs = retryCycleBound({ timeoutMs, backoffBaseMs });
  const arrivalWindowMs = retryArrivalWindow({ timeoutMs, attempts, base: backoffBaseMs, factor, cap, jitter });
  const requiredWindowMs = Math.max(lowerBoundMs, arrivalWindowMs);

  const ttlMs = Math.ceil((requiredWindowMs * (1 + margin)) / roundToMs) * roundToMs;
  const toleranceError = (ttlMs - requiredWindowMs) / requiredWindowMs;

  if (toleranceError > RETENTION_MAX_TOLERANCE + 1e-12) {
    throw new Error(`保留时长 ${ttlMs}ms 相对窗口 ${requiredWindowMs}ms 误差 ${toleranceError.toFixed(3)} 超过两成`);
  }

  return {
    ttlMs,
    requiredWindowMs,
    lowerBoundMs, // 题目公式 τ+b
    arrivalWindowMs,
    margin,
    roundToMs,
    toleranceError,
    withinTolerance: toleranceError <= RETENTION_MAX_TOLERANCE + 1e-12,
  };
}

// 模块加载即算好的生产默认保留时长（4400ms = (3000+1000)*1.1 取整）。
export const ORDER_RETENTION = planRetention(ORDER_CLIENT_POLICY);
