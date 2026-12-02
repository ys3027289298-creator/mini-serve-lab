
// 重试：指数退避 + 抖动，只重试可重试的错误
export function backoff(attempt, { base = 100, factor = 2, cap = 10_000, jitter = 0, rand = Math.random } = {}) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new RangeError('attempt');
  const raw = Math.min(cap, base * Math.pow(factor, attempt));
  if (jitter <= 0) return raw;
  return Math.round(raw * (1 - jitter + rand() * jitter * 2));
}

export function isRetryable(err) {
  if (!err) return false;
  if (err.retryable === true) return true;
  if (err.retryable === false) return false;
  const s = err.status;
  if (typeof s !== 'number') return true; // 网络类错误默认重试
  return s === 408 || s === 429 || s >= 500;
}

export async function retry(fn, { attempts = 3, base = 1, factor = 2, cap = 10, jitter = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), rand = Math.random, isMethodIdempotent = () => true } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(i); }
    catch (err) {
      last = err;
      // 非幂等方法（如创建订单）重试可能重复副作用，必须交给幂等键兜底
      if (!isMethodIdempotent() || !isRetryable(err) || i === attempts - 1) throw err;
      await sleep(backoff(i, { base, factor, cap, jitter, rand }));
    }
  }
  throw last;
}

// 重试决策：只对幂等方法生效；非幂等必须带幂等键才能安全重放
export function canRetry(err, { idempotent = true, idempotencyKey = null } = {}) {
  if (!isRetryable(err)) return { ok: false, reason: 'not_retryable' };
  if (idempotent) return { ok: true, reason: 'idempotent' };
  if (idempotencyKey) return { ok: true, reason: 'idempotency_key' };
  return { ok: false, reason: 'unsafe_non_idempotent' };
}

// 三个可调参数：超时阈值、退避基数、重试次数上限。
// 同一串下游抖动重放两次，必须得到同样的重试次数（确定性）：
// 随机数由种子驱动而不是 Math.random，重放时种子相同即可复现。
export function createSeededRandom(seed) {
  let s = seed >>> 0;
  if (s === 0) s = 0x9e3779b9;
  return function rand() {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_POLICY = Object.freeze({
  timeoutMs: 0,          // 由 timeout 模块按接口 p99 × 1.5 定，这里只承载副本
  baseMs: 250,           // 退避基数：覆盖下游典型恢复时间的量级
  factor: 2,
  capMs: 4000,
  jitterRatio: 0.5,      // 抖动覆盖基数的上下各一半
  maxAttempts: 3,
});

const MAX_POLICY_TOLERANCE = 0.2; // 两成

export function relError(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new RangeError('必须是有限数字');
  if (b === 0) return a === 0 ? 0 : Infinity;
  return Math.abs(a - b) / Math.abs(b);
}

export function assertPolicyWithinTolerance(planA, planB, tolerance = MAX_POLICY_TOLERANCE) {
  for (const key of ['timeoutMs', 'baseMs', 'maxAttempts']) {
    const rel = relError(planA[key], planB[key]);
    if (!(rel <= tolerance)) {
      throw new RangeError(`${key} 误差 ${(rel * 100).toFixed(2)}% 超过两成 (${planA[key]} vs ${planB[key]})`);
    }
  }
  return true;
}

// 重放的确定性核心：重试次数只由「下游抖动序列」与 maxAttempts 决定，
// 与随机数无关。抖动只改写等待时长（种子固定时照样可复现），
// 所以同一串下游抖动重放两次，重试次数必然一样。
export function simulateRetries({ failures, policy, rand = Math.random, startAt = 0 }) {
  const p = { ...DEFAULT_POLICY, ...policy };
  if (!Array.isArray(failures) || failures.length === 0) {
    throw new RangeError('failures 必须是非空数组');
  }
  if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) throw new RangeError('maxAttempts 必须是正整数');
  const delays = [];
  let attempts = 0;
  let t = startAt;
  for (let i = 0; i < p.maxAttempts; i++) {
    attempts++;
    if (failures[i] !== true) return { attempts, delays, recovered: true, finishedAt: t };
    if (i === p.maxAttempts - 1) break;
    const delay = backoff(i, { base: p.baseMs, factor: p.factor, cap: p.capMs, jitter: p.jitterRatio, rand });
    delays.push(delay);
    t += delay;
  }
  return { attempts, delays, recovered: false, finishedAt: t };
}

// 抖动窗口模型：下游在 [0, waveMs) 内抖动，调用开始时刻落在窗口内就失败。
// 立即重试（base=0）每次都停在 t≈0，永远撞在窗口里；退避把调用推出窗口。
// 这个模型用来量化「立即重试等于白试」，不用于重放次数验收（次数看失败序列）。
export function simulateAgainstWave({ waveMs, policy, rand = Math.random, startAt = 0 }) {
  if (!Number.isFinite(waveMs) || waveMs < 0) throw new RangeError('waveMs 必须是非负数');
  const p = { ...DEFAULT_POLICY, ...policy };
  if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) throw new RangeError('maxAttempts 必须是正整数');
  const delays = [];
  let attempts = 0;
  let t = startAt;
  for (let i = 0; i < p.maxAttempts; i++) {
    attempts++;
    if (t >= waveMs) return { attempts, delays, recovered: true, finishedAt: t };
    if (i === p.maxAttempts - 1) break;
    const delay = backoff(i, { base: p.baseMs, factor: p.factor, cap: p.capMs, jitter: p.jitterRatio, rand });
    delays.push(delay);
    t += delay;
  }
  return { attempts, delays, recovered: false, finishedAt: t };
}

// 退避基数由「下游恢复所需的典型时间」定：首发与首重均在恢复窗口内，
// 第一次退避应当至少能等到抖动过去，故 base ≈ 恢复时间；抖动上下各半，
// 让重试时刻落在 [0.5, 1.5] × base 而不是每次都撞在同一个波峰。
export function baseFromRecovery(recoveryMs, { jitterRatio = DEFAULT_POLICY.jitterRatio } = {}) {
  if (!Number.isFinite(recoveryMs) || recoveryMs <= 0) throw new RangeError('recoveryMs 必须是正数');
  if (!(jitterRatio >= 0 && jitterRatio <= 1)) throw new RangeError('jitterRatio 必须在 [0, 1] 内');
  return recoveryMs;
}

// 给定一组候选参数，验证重放确定性成立（同一串抖动重放两次得到同样重试次数）。
export function verifyPolicy({ policy, failures, seeds = [1, 2, 3] }) {
  const replay = seeds.map((seed) => simulateRetries({ failures, policy, rand: createSeededRandom(seed) }));
  const deterministic = replay.every((r) => r.attempts === replay[0].attempts);
  return { deterministic, attempts: replay.map((r) => r.attempts), delays: replay.map((r) => r.delays) };
}

