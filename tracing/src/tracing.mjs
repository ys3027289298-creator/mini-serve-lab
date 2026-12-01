
// 链路追踪：span 嵌套、耗时统计、采样、慢调用定位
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
    // 子树总耗时包含子 span，自身耗时是总和减去孩子
    selfTime(span) {
      if (!span || span.dur == null) return -1;
      const kids = span.children.reduce((a, c) => a + (c.dur ?? 0), 0);
      return span.dur - kids;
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
