
// 超时治理：分级预算、级联扣减、超时归因
export function budgetChain(totalMs, stages) {
  if (totalMs <= 0 || !stages?.length) return null;
  // 上游给下游的预算必须递减，否则下游用完整个预算上游就没时间了
  let left = totalMs;
  const out = [];
  for (const name of stages) {
    const share = Math.floor(left / (stages.length - out.length));
    out.push({ name, ms: share });
    left -= share;
  }
  return out;
}

// 级联：下游剩余 = 上游剩余 - 已耗时，减到 0 就不该再调
export function remaining(upstreamMs, elapsedMs) {
  const r = upstreamMs - elapsedMs;
  return r > 0 ? r : 0;
}

// 归因：超时是本地慢还是下游慢，看耗时分布
export function attribute({ localMs, downstreamMs, budgetMs }) {
  const total = localMs + downstreamMs;
  if (total <= budgetMs) return { exceeded: false };
  return {
    exceeded: true,
    dominant: downstreamMs > localMs ? 'downstream' : 'local',
    over: total - budgetMs,
  };
}

// 重试预算：总超时除以单次超时决定最多重试几次
export function maxAttempts(budgetMs, perAttemptMs) {
  if (budgetMs <= 0 || perAttemptMs <= 0) return 0;
  return Math.max(1, Math.floor(budgetMs / perAttemptMs));
}
