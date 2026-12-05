
// 重试：指数退避 + 抖动，只重试可重试的错误
export function backoff(attempt, { base = 100, factor = 2, cap = 10_000, jitter = 0 } = {}) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new RangeError('attempt');
  const raw = Math.min(cap, base * Math.pow(factor, attempt));
  if (jitter <= 0) return raw;
  return Math.round(raw * (1 - jitter + Math.random() * jitter * 2));
}

export function isRetryable(err) {
  if (!err) return false;
  if (err.retryable === true) return true;
  if (err.retryable === false) return false;
  const s = err.status;
  if (typeof s !== 'number') return true; // 网络类错误默认重试
  return s === 408 || s === 429 || s >= 500;
}

export async function retry(fn, { attempts = 3, base = 1, factor = 2, cap = 10, jitter = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(i); }
    catch (err) {
      last = err;
      if (!isRetryable(err) || i === attempts - 1) throw err;
      await sleep(backoff(i, { base, factor, cap, jitter }));
    }
  }
  throw last;
}
