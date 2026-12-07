
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildKey, keyAcceptance, scrub, withinWindow, aggregate,
  crossUserRatio, prefetchWaste, shouldPrefetch, WINDOW_MS,
} from '../src/suggest.mjs';

const DAY = 24 * 60 * 60 * 1000;

test('聚合键带查询人身份', () => {
  assert.equal(buildKey('u1', '张'), 'u1:张');
});
test('同一前缀不同人键不同', () => {
  assert.notEqual(buildKey('u1', '张'), buildKey('u2', '张'));
});
test('同一个人重放两次键稳定', () => {
  assert.equal(buildKey('u1', '张'), buildKey('u1', '张'));
});
test('身份判据：同人重放稳定、异人隔离', () => {
  const replay = keyAcceptance(
    { viewer: 'u1', prefix: '张' },
    { viewer: 'u1', prefix: '张' },
  );
  assert.deepEqual(replay, { replayStable: true, isolated: false });
  const other = keyAcceptance(
    { viewer: 'u1', prefix: '张' },
    { viewer: 'u2', prefix: '张' },
  );
  assert.deepEqual(other, { replayStable: false, isolated: true });
});

test('敏感记录在聚合前剔除', () => {
  const events = [
    { id: 1, biz: 'hr' },
    { id: 2, biz: 'fin' },
    { id: 3, biz: 'ops' },
  ];
  const r = scrub(events, (e) => e.biz === 'hr' || e.biz === 'fin');
  assert.deepEqual(r.kept.map((e) => e.id), [3]);
  assert.equal(r.droppedCount, 2);
});
test('没有敏感记录时全保留', () => {
  const r = scrub([{ id: 1 }, { id: 2 }], () => false);
  assert.equal(r.kept.length, 2);
  assert.equal(r.droppedCount, 0);
});

test('窗口只留最近七天', () => {
  const now = 10 * DAY;
  const events = [
    { at: now },
    { at: now - 6 * DAY },
    { at: now - 8 * DAY },
  ];
  const r = withinWindow(events, now);
  assert.equal(r.length, 2);
});
test('窗口边界上的记录算在内', () => {
  const now = 100;
  const r = withinWindow([{ at: now - WINDOW_MS }], now);
  assert.equal(r.length, 1);
});

test('聚合按身份隔离：两人同前缀各拿各的候选', () => {
  const events = [
    { viewer: 'u1', prefix: '张', target: '张三', at: 1 },
    { viewer: 'u1', prefix: '张', target: '张三', at: 2 },
    { viewer: 'u2', prefix: '张', target: '张伟', at: 3 },
  ];
  const agg = aggregate(events, 10);
  assert.deepEqual(agg.get(buildKey('u1', '张')), ['张三']);
  assert.deepEqual(agg.get(buildKey('u2', '张')), ['张伟']);
});
test('聚合按频次排序并截断到 n', () => {
  const events = [
    { viewer: 'u1', prefix: 'a', target: 'x', at: 1 },
    { viewer: 'u1', prefix: 'a', target: 'y', at: 1 },
    { viewer: 'u1', prefix: 'a', target: 'y', at: 1 },
  ];
  const agg = aggregate(events, 1);
  assert.deepEqual(agg.get(buildKey('u1', 'a')), ['y']);
});
test('旧键（只有前缀）会跨用户串候选，新键不会', () => {
  const legacyKey = (e) => e.prefix;
  const events = [
    { viewer: 'u1', prefix: '张', target: '张三' },
    { viewer: 'u2', prefix: '张', target: '张伟' },
  ];
  // 旧键把两个人聚到了同一个桶
  assert.equal(new Set(events.map(legacyKey)).size, 1);
  // 新键是两个桶
  assert.equal(new Set(events.map((e) => buildKey(e.viewer, e.prefix))).size, 2);
});

test('跨用户命中比例', () => {
  const r = crossUserRatio([
    { viewer: 'u1', owner: 'u1' },
    { viewer: 'u1', owner: 'u2' },
    { viewer: 'u2', owner: 'u1' },
    { viewer: 'u2', owner: 'u2' },
  ]);
  assert.equal(r.total, 4);
  assert.equal(r.cross, 2);
  assert.equal(r.ratio, 0.5);
});
test('修好身份键后跨用户命中为零', () => {
  const r = crossUserRatio([
    { viewer: 'u1', owner: 'u1' },
    { viewer: 'u2', owner: 'u2' },
  ]);
  assert.equal(r.ratio, 0);
});
test('没有命中时比例为零而不是 NaN', () => {
  assert.deepEqual(crossUserRatio([]), { total: 0, cross: 0, ratio: 0 });
});

test('预取浪费按公式计算', () => {
  const r = prefetchWaste({ avgBytes: 800, prefixesPerDay: 1000, missRate: 0.9 });
  assert.equal(r.wastedBytes, 720000);
  assert.equal(r.usefulRate, 0.1);
});
test('全部命中时浪费为零', () => {
  const r = prefetchWaste({ avgBytes: 100, prefixesPerDay: 10, missRate: 0 });
  assert.equal(r.wastedBytes, 0);
});

test('一个字不预取', () => {
  assert.deepEqual(shouldPrefetch('张'), { fire: false, count: 0 });
});
test('达到最小长度才预取，条数随长度收敛', () => {
  const two = shouldPrefetch('张三');
  assert.equal(two.fire, true);
  assert.equal(two.count, 5);
  const four = shouldPrefetch('张三李四');
  assert.equal(four.fire, true);
  assert.ok(four.count < two.count);
});
test('空输入不预取', () => {
  assert.equal(shouldPrefetch('').fire, false);
});
