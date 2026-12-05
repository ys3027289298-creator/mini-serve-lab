
// 请求轨迹：采样、字段裁剪、慢请求必留、关联 id
export function createTrail({ sampleRate = 0.1, slowMs = 1000, rand = Math.random } = {}) {
  const kept = [];
  const dropped = [];
  return {
    // 慢请求无条件保留，其余按采样率
    record(entry) {
      const slow = (entry.durMs ?? 0) >= slowMs;
      const sampled = rand() < sampleRate;
      if (!slow && !sampled) { dropped.push(entry.id); return { kept: false }; }
      kept.push({ ...entry, slow, sampled });
      return { kept: true, slow };
    },
    // 字段裁剪：只留白名单里的，避免把请求体原样落盘
    project(entry, allow = ['id', 'method', 'path', 'status', 'durMs', 'traceId']) {
      const out = {};
      for (const k of allow) if (entry[k] !== undefined) out[k] = entry[k];
      return out;
    },
    // 关联：同一 traceId 的请求归成一组
    groupByTrace(list = kept) {
      const m = new Map();
      for (const e of list) {
        const k = e.traceId ?? 'none';
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(e);
      }
      return m;
    },
    get keptCount() { return kept.length; },
    get droppedCount() { return dropped.length; },
    // 采样率估算：保留数除以总数，用于验证采样是否符合预期
    effectiveRate() {
      const t = kept.length + dropped.length;
      return t ? kept.length / t : 0;
    },
    all() { return [...kept]; },
  };
}
