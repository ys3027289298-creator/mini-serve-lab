
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayLog, sameTrace } from '../src/replay.mjs';
import {
  buildZonedIncidentLog,
  buildGlobalIncidentLog,
  replayIncident,
  summarizeIncident,
  INCIDENT_OPTIONS,
} from '../src/incident.mjs';

test('同一事故日志双跑（分区策略）决策轨迹深相等', () => {
  const log = buildZonedIncidentLog();
  const r1 = replayLog(log, 'zoned', INCIDENT_OPTIONS);
  const r2 = replayLog(log, 'zoned', INCIDENT_OPTIONS);
  assert.equal(sameTrace(r1.trace, r2.trace), true);
  assert.deepEqual(r1.trace, r2.trace);
});

test('同一事故日志双跑（全局策略，含 40 分钟级联）决策轨迹深相等', () => {
  const log = buildGlobalIncidentLog();
  const r1 = replayLog(log, 'global', INCIDENT_OPTIONS);
  const r2 = replayLog(log, 'global', INCIDENT_OPTIONS);
  assert.equal(sameTrace(r1.trace, r2.trace), true);
  assert.deepEqual(r1.trace, r2.trace);
});

test('小故障日志在任意“重放时刻”判定一致：窗口只认条目时间', () => {
  // 全部事件落在固定锚点的同一桶；即使两次构造的运行环境时间不同
  // （引擎根本不读时钟），轨迹也必须相同。
  const log = [
    { t: 100, type: 'request', zone: 'a', instance: 'a-1', ok: false },
    { t: 200, type: 'request', zone: 'a', instance: 'a-2', ok: false },
    { t: 300, type: 'request', zone: 'a', instance: 'a-3', ok: false },
    { t: 20_000, type: 'probe', policy: 'zoned', zone: 'a',
      results: [{ instance: 'a-1', ok: true }, { instance: 'a-2', ok: true }] },
  ];
  const opts = { zoneSizes: { a: 6 }, ratioThreshold: 0.5, probeRatio: 0.3 };
  const a = replayLog(log, 'zoned', opts);
  const b = replayLog(log.map((e) => ({ ...e })).reverse(), 'zoned', opts); // 逆序输入也按时间排序
  assert.equal(a.trace.some((d) => d.action === 'open' && d.zone === 'a'), true);
  assert.equal(a.trace.at(-1).action, 'close');
  assert.deepEqual(a.trace, b.trace);
});

test('头条事故：分区门只熔 a 区一次，154.1s 比例探针达标关闭', () => {
  const run = replayIncident('zoned');
  const s = summarizeIncident(run);
  assert.equal(s.openCount, 1);
  assert.equal(s.firstOpenAt, 4_100);
  assert.equal(s.firstOpenScope, 'a');
  assert.equal(s.firstOpenBlast, 6);
  assert.equal(s.lastCloseAt, 154_100);
  assert.deepEqual(s.scopesOpened, ['a']);
  const open = run.result.trace.find((d) => d.action === 'open');
  assert.equal(open.ratio, 0.5);
  // b/c 两区从未出现 open 决策
  assert.equal(run.result.trace.filter((d) => d.action === 'open' && (d.zone === 'b' || d.zone === 'c')).length, 0);
});

test('头条事故：全局门首熔作用域是全站 20 实例，且级联周期反复', () => {
  const run = replayIncident('global');
  const s = summarizeIncident(run);
  assert.equal(s.firstOpenAt, 4_100);
  assert.equal(s.firstOpenScope, '*');
  assert.equal(s.firstOpenBlast, 20);
  assert.ok(s.openCount > 100, `期望级联产生上百个周期，实际 ${s.openCount}`);
  assert.ok(s.lastCloseAt >= 40 * 60_000 - 60_000);
  // 第一次恢复确实由单点 a-1 探通触发（24.1s 的探针槽）
  const firstClose = run.result.trace.find((d) => d.action === 'close');
  assert.equal(firstClose.t, 24_100);
  assert.equal(firstClose.probeInstance, 'a-1');
});

test('两种策略对同一首波的首次熔断时刻相同、作用域不同', () => {
  const z = replayIncident('zoned').result.trace.find((d) => d.action === 'open');
  const g = replayIncident('global').result.trace.find((d) => d.action === 'open');
  assert.equal(z.t, g.t); // 都是第 3 个超时到达的 4.1s
  assert.equal(z.zone, 'a');
  assert.equal(g.scope, '*');
});
