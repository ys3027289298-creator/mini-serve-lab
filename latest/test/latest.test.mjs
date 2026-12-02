
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLatestGuard } from '../src/latest.mjs';

const delayed = (value, ms) => () => new Promise((r) => setTimeout(() => r(value), ms));

test('序号单调递增', () => {
  const g = createLatestGuard();
  assert.equal(g.next(), 1);
  assert.equal(g.next(), 2);
  assert.equal(g.current(), 2);
});

test('严格相等比较：过期序号不被接受', () => {
  const g = createLatestGuard();
  const first = g.next();
  g.next();
  assert.equal(g.isCurrent(first), false);
  assert.equal(g.isCurrent(g.current()), true);
});

test('乱序响应：后发先至，先发的空响应回来时已过期被丢弃', async () => {
  const g = createLatestGuard();
  const seen = [];
  // 用户快速打三个字，首字请求慢且返回空，末字请求快且先回来
  const p1 = g.run(delayed([], 30)).then((r) => { if (!r.stale) seen.push(r.value); });
  const p2 = g.run(delayed(['中间结果'], 15)).then((r) => { if (!r.stale) seen.push(r.value); });
  const p3 = g.run(delayed(['最终结果'], 5)).then((r) => { if (!r.stale) seen.push(r.value); });
  await Promise.all([p1, p2, p3]);
  // 只有最新一次（第三个请求）的结果被接受
  assert.deepEqual(seen, [['最终结果']]);
});

test('反例复现：没有序号保护时，第一个字的旧结果会覆盖第三个字的结果', async () => {
  // 对照实验：不做序号检查，谁回来就渲染谁
  const seen = [];
  const unsafe = (p) => p.then((v) => seen.push(v));
  await Promise.all([
    unsafe(delayed([], 30)()),       // 第一个字，慢，空
    unsafe(delayed(['最终结果'], 5)()),
  ]);
  // 最终渲染被过期空值覆盖 —— 正是线上现象
  assert.deepEqual(seen, [['最终结果'], []]);
  // 加了序号保护后不会
  const g = createLatestGuard();
  const guarded = [];
  const q1 = g.run(delayed([], 30)).then((r) => { if (!r.stale) guarded.push(r.value); });
  const q2 = g.run(delayed(['最终结果'], 5)).then((r) => { if (!r.stale) guarded.push(r.value); });
  await Promise.all([q1, q2]);
  assert.deepEqual(guarded, [['最终结果']]);
});

test('最新请求本身不会被误判为过期', async () => {
  const g = createLatestGuard();
  const r = await g.run(delayed('ok', 1));
  assert.equal(r.stale, false);
  assert.equal(r.value, 'ok');
});

test('重放确定：同一输入重放两次，接受的都是各自最新响应', async () => {
  async function replay() {
    const g = createLatestGuard();
    const out = [];
    const a = g.run(delayed('a', 10)).then((r) => { if (!r.stale) out.push(r.value); });
    const b = g.run(delayed('b', 1)).then((r) => { if (!r.stale) out.push(r.value); });
    await Promise.all([a, b]);
    return out;
  }
  assert.deepEqual(await replay(), ['b']);
  assert.deepEqual(await replay(), ['b']);
});
