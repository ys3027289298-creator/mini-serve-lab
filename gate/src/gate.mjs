
// 健康门：权重、熔断、恢复、单点判定
export function weight(state) {
  if (state.failed) return 0;
  if (state.starting) return 0.5;
  return 1;
}

// 熔断：连续失败达到阈值就关，阈值由可容忍的误判定出
export function trip(failures, threshold) {
  return { open: failures >= threshold, failures, threshold };
}

// 恢复：探针成功一次不算，要连续成功若干次
export function probe(state, ok, need) {
  const n = ok ? (state.streak ?? 0) + 1 : 0;
  return { streak: n, close: n >= need };
}

// 单点：所有实例都失败才算整体不可用，部分失败按权重折算
export function avail(instances) {
  if (!instances.length) return { ok: false, ratio: 0 };
  const w = instances.reduce((a, i) => a + weight(i), 0);
  const ratio = w / instances.length;
  return { ok: ratio > 0, ratio };
}
