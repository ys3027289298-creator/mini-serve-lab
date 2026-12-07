
// 回填：分批、断点、幂等、校验
export function chunks(total, size) {
  const out = [];
  for (let i = 0; i < total; i += size) out.push({ from: i, to: Math.min(total, i + size) });
  return out;
}

// 断点：从上次失败的位置继续，不能从头
export function resume(state) {
  return { from: state.cursor ?? 0, done: (state.cursor ?? 0) >= (state.total ?? 0) };
}

// 幂等：同一批重跑要给同样的结果
export function batchId(jobId, from, to) {
  return `${jobId}:${from}-${to}`;
}

// 校验：回填之后总数要等于源的总数，不等就停
export function verify(srcCount, dstCount) {
  return { ok: srcCount === dstCount, diff: dstCount - srcCount };
}
