// 链路追踪：span 嵌套、耗时统计、采样、慢调用定位

// 多个时间区间的并集长度。子 span 并行时区间会重叠，
// 自身耗时必须减去并集而不是区间长度之和，否则会被多扣甚至扣成负数。
export function unionLength(intervals) {
  const xs = [];
  for (const [s, e] of intervals) if (e > s) xs.push([s, e]);
  xs.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = null;
  let curEnd = null;
  for (const [s, e] of xs) {
    if (curStart === null) { curStart = s; curEnd = e; continue; }
    if (s > curEnd) { total += curEnd - curStart; curStart = s; curEnd = e; }
    else if (e > curEnd) curEnd = e;
  }
  if (curStart !== null) total += curEnd - curStart;
  return total;
}

// 尾部采样的内存上界：吞吐 × 每条 trace 的 span 数 × 单 span 字节数 × 在途窗口（秒）。
// 默认在途窗口 1 秒，也就是「每秒请求数 × 平均 span 数 × 单 span 大小」。
export function bufferMemoryBound({ rps, spansPerRequest, spanBytes, latencySec = 1 }) {
  return rps * spansPerRequest * spanBytes * latencySec;
}

// 尾部采样：先把整条 trace 的 span 全部缓冲，请求结束时再决定留不留，
// 这样慢请求不会因为头部采样率低而被提前丢掉。
// budgetBytes 是硬上界；超了先淘汰最老的未完成 trace，内存不会随流量无限增长。
export function createTailSampler({
  budgetBytes = 8 * 1024 * 1024,
  spanBytes = 256,
  sizeOf = () => spanBytes,
  keepIf = () => true,
  now = () => Date.now(),
  onDrop = null,
} = {}) {
  const traces = new Map();
  let bytes = 0;
  let peakBytes = 0;
  let droppedSpans = 0;
  let droppedTraces = 0;

  const drop = (id, tr) => {
    bytes -= tr.bytes;
    traces.delete(id);
    droppedTraces++;
    droppedSpans += tr.spans.length;
    if (onDrop) onDrop(id, tr);
  };

  return {
    add(traceId, span) {
      const size = sizeOf(span);
      let tr = traces.get(traceId);
      if (!tr) {
        tr = { id: traceId, spans: [], bytes: 0, start: now() };
        traces.set(traceId, tr);
      }
      // Map 的插入顺序就是最老优先；只淘汰别的 trace，当前 trace 放不下就丢这个 span
      while (bytes + size > budgetBytes && traces.size) {
        const [oldId, old] = traces.entries().next().value;
        if (oldId === traceId) break;
        drop(oldId, old);
      }
      if (bytes + size > budgetBytes) { droppedSpans++; return false; }
      tr.spans.push(span);
      tr.bytes += size;
      bytes += size;
      if (bytes > peakBytes) peakBytes = bytes;
      return true;
    },
    // 请求结束时做决定：默认全留，也可传 keepIf 或单次 decision
    finish(traceId, decision) {
      const tr = traces.get(traceId);
      if (!tr) return null;
      bytes -= tr.bytes;
      traces.delete(traceId);
      const keep = decision ?? keepIf(tr);
      return keep ? tr.spans : null;
    },
    get bytes() { return bytes; },
    get peakBytes() { return peakBytes; },
    get openTraces() { return traces.size; },
    get droppedSpans() { return droppedSpans; },
    get droppedTraces() { return droppedTraces; },
  };
}

// 层内权重：该层总请求数 / 该层采样数，用来把分层样本还原成整体分布
export function stratifiedWeight(total, sampled) {
  return sampled > 0 ? total / sampled : 0;
}

// 加权分位数：按 value 升序累加权重，达到 p 的总权重时取当前值
export function weightedPercentile(samples, p) {
  const xs = samples.filter((x) => x.weight > 0).sort((a, b) => a.value - b.value);
  if (!xs.length) return null;
  const total = xs.reduce((a, x) => a + x.weight, 0);
  const target = Math.min(total, Math.max(0, p * total));
  let acc = 0;
  for (const x of xs) {
    acc += x.weight;
    if (acc >= target) return x.value;
  }
  return xs.at(-1).value;
}

// 分层采样：按请求类型分层，记录各层总数与采样耗时，再按层内权重还原分位数。
// 只按耗时采样会让高频快请求永远进不了样本，未加权的 P99 会偏。
export function createStratifiedSampler() {
  const layers = new Map();
  const get = (name) => {
    let l = layers.get(name);
    if (!l) { l = { total: 0, samples: [] }; layers.set(name, l); }
    return l;
  };
  return {
    // 记录该层总请求数（未采样的也算）
    observe(name, n = 1) { get(name).total += n; },
    // 只记录一个已采样的耗时
    sample(name, duration) { get(name).samples.push(duration); },
    // 便捷写法：计数一次，sampled 为真时同时记耗时
    record(name, duration, sampled = true) {
      const l = get(name);
      l.total++;
      if (sampled) l.samples.push(duration);
    },
    weight(name) {
      const l = layers.get(name);
      return l ? stratifiedWeight(l.total, l.samples.length) : 0;
    },
    weights() {
      return Object.fromEntries(
        [...layers].map(([k, l]) => [k, stratifiedWeight(l.total, l.samples.length)]),
      );
    },
    // 全部层合并后的加权分位数
    percentile(p) {
      const xs = [];
      for (const l of layers.values()) {
        const w = stratifiedWeight(l.total, l.samples.length);
        for (const value of l.samples) xs.push({ value, weight: w });
      }
      return weightedPercentile(xs, p);
    },
    // 单层内部的分位数，层内样本权重相同
    layerPercentile(name, p) {
      const l = layers.get(name);
      if (!l) return null;
      return weightedPercentile(l.samples.map((value) => ({ value, weight: 1 })), p);
    },
    stats() {
      return Object.fromEntries(
        [...layers].map(([k, l]) => [k, {
          total: l.total,
          sampled: l.samples.length,
          weight: stratifiedWeight(l.total, l.samples.length),
        }]),
      );
    },
  };
}

export function createTracer({ sampleRate = 1, now = () => Date.now(), rand = Math.random } = {}) {
  const spans = [];
  const stack = [];
  return {
    start(name, attrs = {}) {
      const sampled = rand() < sampleRate;
      const span = { name, attrs, start: now(), end: null, children: [], sampled, parent: stack.at(-1) ?? null };
      if (span.parent) span.parent.children.push(span);
      stack.push(span);
      if (!span.parent) spans.push(span);
      return span;
    },
    end(span) {
      if (!span) return null;
      span.end = now();
      span.dur = span.end - span.start;
      const i = stack.lastIndexOf(span);
      if (i >= 0) stack.length = i;
      return span.dur;
    },
    // 自身耗时 = 总时长 - 子 span 区间的并集长度。
    // 并行子调用重叠的部分只扣一次，不会把自身耗时算成负数。
    selfTime(span) {
      if (!span || span.dur == null) return -1;
      const lo = span.start ?? 0;
      const hi = span.end ?? lo + span.dur;
      const intervals = [];
      for (const c of span.children) {
        if (c.dur == null || c.start == null || c.end == null) continue;
        const s = Math.max(lo, c.start);
        const e = Math.min(hi, c.end);
        if (e > s) intervals.push([s, e]);
      }
      const busy = unionLength(intervals);
      return Math.max(0, span.dur - busy);
    },
    // 超阈值的 span，按耗时降序
    slow(threshold) {
      const out = [];
      const walk = (s) => {
        if (s.dur != null && s.dur >= threshold) out.push(s);
        for (const c of s.children) walk(c);
      };
      for (const s of spans) walk(s);
      return out.sort((a, b) => b.dur - a.dur);
    },
    roots() { return [...spans]; },
    depth(span) {
      let d = 0, p = span?.parent;
      while (p) { d++; p = p.parent; }
      return d;
    },
  };
}
