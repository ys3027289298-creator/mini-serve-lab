
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTracer,
  unionLength,
  bufferMemoryBound,
  createTailSampler,
  stratifiedWeight,
  weightedPercentile,
  createStratifiedSampler,
} from '../src/tracing.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('span 记录耗时', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const s = tr.start('db');
  c.tick(50);
  assert.equal(tr.end(s), 50);
});
test('嵌套 span 挂在父上', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const child = tr.start('db');
  assert.equal(child.parent, p);
  assert.equal(p.children.length, 1);
});
test('只有根进入 roots', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  tr.start('a'); tr.start('b'); tr.end({ start: 0, end: 0, dur: 0, children: [] });
  assert.equal(tr.roots().length, 1);
});
test('自身耗时扣除子 span', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const ch = tr.start('db');
  c.tick(30); tr.end(ch);
  c.tick(20); tr.end(p);
  assert.equal(p.dur, 50);
  assert.equal(tr.selfTime(p), 20);
});
test('深度计算', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const a = tr.start('a');
  const b = tr.start('b');
  const cc = tr.start('c');
  assert.equal(tr.depth(cc), 2);
  tr.end(cc); tr.end(b); tr.end(a);
});
test('慢调用按耗时降序', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const a = tr.start('fast'); c.tick(5); tr.end(a);
  const b = tr.start('slow'); c.tick(100); tr.end(b);
  const r = tr.slow(10);
  assert.equal(r[0].name, 'slow');
  assert.equal(r.length, 1);
});
test('采样率为 0 时全部不采样', () => {
  const tr = createTracer({ sampleRate: 0, rand: () => 0.5 });
  assert.equal(tr.start('x').sampled, false);
});
test('采样率 1 时全部采样', () => {
  const tr = createTracer({ sampleRate: 1, rand: () => 0 });
  assert.equal(tr.start('x').sampled, true);
});
test('未结束的 span 不算慢调用', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  tr.start('x');
  assert.equal(tr.slow(0).length, 0);
});

// --- 自身耗时：子 span 区间取并集，重叠不重复扣 ---
test('无子 span 时自身耗时等于总时长', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  c.tick(80); tr.end(p);
  assert.equal(tr.selfTime(p), 80);
});
test('串行子 span 自身耗时等于总时长减子时长', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const a = tr.start('a'); c.tick(30); tr.end(a);
  const b = tr.start('b'); c.tick(20); tr.end(b);
  c.tick(10); tr.end(p);
  assert.equal(p.dur, 60);
  assert.equal(tr.selfTime(p), 10);
});
test('并行子 span 重叠部分只扣一次', () => {
  // 父从 0 到 200；子 a 覆盖 0-120，子 b 覆盖 80-200，并行重叠 80-120。
  // 并集是 0-200，自身耗时是 0；若按和算会得到 200-240 = -40。
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const a = tr.start('a');
  c.tick(120); tr.end(a);
  const bStartAt = 80;
  // b 实际在 80 开始，这里用固定时间构造重叠
  const b = { name: 'b', attrs: {}, start: bStartAt, end: 200, dur: 120, children: [], parent: p, sampled: true };
  p.children.push(b);
  c.tick(80); tr.end(p);
  assert.equal(p.dur, 200);
  assert.equal(unionLength([[0, 120], [80, 200]]), 200);
  assert.equal(tr.selfTime(p), 0);
});
test('多个重叠子 span 自身耗时非负', () => {
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  const a = tr.start('a'); c.tick(100); tr.end(a);
  const b = tr.start('b'); c.tick(100); tr.end(b);
  c.tick(20); tr.end(p);
  const self = tr.selfTime(p);
  assert.ok(self >= 0, `selfTime should not be negative, got ${self}`);
  assert.equal(self, 20);
});
test('子 span 超出父区间只算父区间内的部分', () => {
  assert.equal(unionLength([[10, 50], [40, 90], [85, 120]]), 110);
  const c = clock();
  const tr = createTracer({ now: c.now });
  const p = tr.start('http');
  p.children.push({ name: 'stray', start: 50, end: 150, dur: 100, children: [], sampled: true });
  c.tick(100); tr.end(p);
  // 子 span 越界到父外面，裁剪后只占父的 50-100，父自身的 0-50 仍是自身耗时
  assert.equal(tr.selfTime(p), 50);
});

// --- 尾部采样：完整缓冲整条 trace，结束时决定，并受内存上界约束 ---
test('尾部采样能留下头部采样率会丢掉的慢请求', () => {
  const sampler = createTailSampler({ keepIf: (tr) => tr.spans.some((s) => s.dur >= 500) });
  // 头部按 1% 会丢弃的慢请求，这里被完整记下，结束时按耗时留下
  sampler.add('slow-trace', { name: 'root', dur: 2000 });
  sampler.add('slow-trace', { name: 'db', dur: 600 });
  sampler.add('fast-trace', { name: 'root', dur: 5 });
  assert.equal(sampler.finish('slow-trace').length, 2);
  assert.equal(sampler.finish('fast-trace'), null);
});
test('尾部分流只保留命中的 trace', () => {
  const sampler = createTailSampler({ keepIf: (tr) => tr.spans.some((s) => s.dur >= 500) });
  sampler.add('slow', { name: 'root', dur: 2000 });
  sampler.add('fast', { name: 'root', dur: 5 });
  const slow = sampler.finish('slow');
  const fast = sampler.finish('fast');
  assert.equal(slow.length, 1);
  assert.equal(fast, null);
});
test('结束前不丢慢 span，缓冲完整', () => {
  const sampler = createTailSampler({ keepIf: () => true });
  for (let i = 0; i < 100; i++) sampler.add('t', { name: 'span', dur: i });
  assert.equal(sampler.openTraces, 1);
  assert.equal(sampler.finish('t').length, 100);
});
test('缓冲字节数不超过预算，峰值也受控', () => {
  const budgetBytes = 10 * 1024;
  const sampler = createTailSampler({ budgetBytes, spanBytes: 100 });
  for (let i = 0; i < 500; i++) {
    sampler.add(`trace-${i}`, { name: 'root' });
    sampler.add(`trace-${i}`, { name: 'child' });
    assert.ok(sampler.bytes <= budgetBytes, `bytes ${sampler.bytes} > budget ${budgetBytes}`);
  }
  assert.ok(sampler.peakBytes <= budgetBytes);
});
test('内存上界公式与配置一致', () => {
  // 1000 rps × 8 span/请求 × 300 字节 × 1 秒在途 = 2.4 MB
  assert.equal(bufferMemoryBound({ rps: 1000, spansPerRequest: 8, spanBytes: 300 }), 2_400_000);
  const budget = bufferMemoryBound({ rps: 1000, spansPerRequest: 8, spanBytes: 300 });
  const sampler = createTailSampler({ budgetBytes: budget, spanBytes: 300 });
  for (let i = 0; i < 20000; i++) sampler.add(`t${i % 1500}`, { i });
  assert.ok(sampler.peakBytes <= budget, `peak ${sampler.peakBytes} > bound ${budget}`);
});
test('超预算时淘汰最老的 trace 并计数', () => {
  const sampler = createTailSampler({ budgetBytes: 250, spanBytes: 100 });
  sampler.add('old', {});
  sampler.add('old', {});
  sampler.add('new', {});
  sampler.add('new', {});
  sampler.add('newest', {});
  assert.ok(sampler.droppedTraces >= 1);
  assert.ok(sampler.droppedSpans >= 2);
  assert.equal(sampler.finish('new'), null);
});
test('预算内最后进来的慢 trace 不会被淘汰', () => {
  const sampler = createTailSampler({ budgetBytes: 1000, spanBytes: 100 });
  for (let i = 0; i < 50; i++) sampler.add(`fast-${i}`, { dur: 1 });
  sampler.add('slow', { dur: 5000 });
  assert.equal(sampler.bytes <= 1000, true);
  // slow 是最新的，仍在缓冲里，结束后按耗时留下
  const kept = sampler.finish('slow', true);
  assert.equal(kept.length, 1);
});

// --- 分层采样：按层内权重还原分位数 ---
test('层内权重 = 该层总请求数 / 该层采样数', () => {
  assert.equal(stratifiedWeight(1000, 10), 100);
  assert.equal(stratifiedWeight(100, 0), 0);
  const s = createStratifiedSampler();
  s.observe('read', 1000);
  for (let i = 0; i < 10; i++) s.sample('read', i);
  assert.equal(s.weight('read'), 100);
  assert.deepEqual(s.weights(), { read: 100 });
});
test('分层采样能纠正只采慢请求造成的 P99 偏差', () => {
  // 真实流量：95% 读请求 10ms，5% 写请求 1000ms。真实 P99 是 1000ms。
  // 若只按耗时采样，只会采到写请求，未加权 P99 会错；按层还原后回到 1000ms。
  const s = createStratifiedSampler();
  s.observe('read', 950);
  s.observe('write', 50);
  for (let i = 0; i < 19; i++) s.sample('read', 10);
  for (let i = 0; i < 19; i++) s.sample('write', 1000);
  const p99 = s.percentile(0.99);
  assert.ok(Math.abs(p99 - 1000) / 1000 <= 0.2, `p99=${p99} should be within 20% of 1000`);
  const stats = s.stats();
  assert.equal(stats.read.weight, 50);
  assert.equal(stats.write.weight, 50 / 19);
});
test('高频快请求也进入样本时 P99 不被慢请求主导', () => {
  // 98% 请求 10ms，2% 请求 500ms，整体 P99 落在慢层。
  const s = createStratifiedSampler();
  s.observe('fast', 9800);
  s.observe('slow', 200);
  for (let i = 0; i < 980; i++) s.sample('fast', 10);
  for (let i = 0; i < 20; i++) s.sample('slow', 500);
  const p50 = s.percentile(0.5);
  assert.equal(p50, 10);
  // 权重：fast 10、slow 10，慢层累计到 P99 才被取到
  const p99 = s.percentile(0.99);
  assert.equal(p99, 500);
  // 与真值对照：nearest-rank P99
  const truth = [...Array(9800).fill(10), ...Array(200).fill(500)].sort((a, b) => a - b);
  const trueP99 = truth[Math.ceil(0.99 * truth.length) - 1];
  assert.equal(trueP99, 500);
  assert.ok(Math.abs(p99 - trueP99) <= 0.2 * trueP99);
});
test('加权分位数边界', () => {
  assert.equal(weightedPercentile([], 0.99), null);
  assert.equal(weightedPercentile([{ value: 1, weight: 0 }], 0.5), null);
  assert.equal(
    weightedPercentile([{ value: 10, weight: 99 }, { value: 500, weight: 1 }], 0.99),
    10,
  );
  assert.equal(
    weightedPercentile([{ value: 10, weight: 99 }, { value: 500, weight: 1 }], 0.995),
    500,
  );
});
test('分位数估算误差在两成以内（与真值对照）', () => {
  // 两种请求类型，真实分布已知，分层采样后估算 P99
  const reads = Array.from({ length: 9800 }, () => 10);
  const writes = Array.from({ length: 200 }, () => 400);
  const truth = [...reads, ...writes].sort((a, b) => a - b);
  const trueP99 = truth[Math.floor(0.99 * truth.length)];
  const s = createStratifiedSampler();
  s.observe('read', 9800);
  s.observe('write', 200);
  // 层内各采 1/100
  for (let i = 0; i < 98; i++) s.sample('read', 10);
  for (let i = 0; i < 2; i++) s.sample('write', 400);
  const est = s.percentile(0.99);
  assert.ok(Math.abs(est - trueP99) <= 0.2 * trueP99, `est=${est} true=${trueP99}`);
});
test('不调 observe 只调 record 也能算权重', () => {
  const s = createStratifiedSampler();
  for (let i = 0; i < 100; i++) s.record('read', 10, i < 10);
  assert.equal(s.weight('read'), 10);
  assert.equal(s.layerPercentile('read', 0.5), 10);
});

