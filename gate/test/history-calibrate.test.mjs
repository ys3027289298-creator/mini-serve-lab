
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { generateHistory, SEED, FLEET_ZONE_SIZES } from '../src/history.mjs';
import {
  calibrateThresholds,
  calibrateWindows,
  selectThreshold,
  selectWindow,
  comparePolicies,
  evaluateHistory,
  simulateEpisode,
} from '../src/calibrate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, '..', 'data', 'history-6m.json');

test('半年记录生成器固定种子、双跑深相等', () => {
  const h1 = generateHistory();
  const h2 = generateHistory({ seed: SEED });
  assert.deepEqual(h1, h2);
  assert.equal(h1.meta.seed, 20261208);
});

test('提交的 JSON 夹具与生成器输出一致', () => {
  const onDisk = JSON.parse(readFileSync(fixturePath, 'utf8'));
  assert.deepEqual(onDisk, generateHistory());
});

test('记录拓扑为 20 实例 / 3 区（a=6，b/c=7）且时间有序', () => {
  const h = generateHistory();
  assert.deepEqual(h.meta.zoneSizes, FLEET_ZONE_SIZES);
  assert.equal(h.meta.fleetInstances, 20);
  assert.equal(h.zones.a.length, 6);
  assert.equal(h.zones.b.length, 7);
  assert.equal(h.zones.c.length, 7);
  const starts = h.episodes.map((e) => e.start);
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
  assert.ok(h.meta.counts.jitter >= 50);
  assert.equal(h.meta.counts.outage, 14);
  assert.ok(h.episodes.some((e) => e.id === 'INCIDENT-2026-12-08'));
});

test('阈值标定选中 0.5：该档零误熔断且零漏判', () => {
  const h = generateHistory();
  const table = calibrateThresholds(h);
  const chosen = selectThreshold(table);
  assert.equal(chosen.threshold, 0.5);
  const row05 = table.find((r) => Math.abs(r.threshold - 0.5) < 1e-9);
  assert.equal(row05.falseTrips, 0);
  assert.equal(row05.missed, 0);
  // 更低档位必然产生误熔断（抖动里有 2 实例的 a 区 / 3 实例的 b,c 区）
  const low = table.find((r) => r.threshold === 0.25);
  assert.ok(low.falseTrips > 0);
  const third = table.find((r) => Math.abs(r.threshold - 1 / 3) < 1e-9);
  assert.ok(third.falseTrips > 0);
  // 更高档位漏掉头条（a 区 3/6=0.5）
  const high = table.find((r) => r.threshold === 0.6);
  assert.ok(high.missed >= 1);
});

test('窗口标定覆盖五种长度且 0.5 阈值下全部零误判', () => {
  const h = generateHistory();
  const table = calibrateWindows(h, { threshold: 0.5 });
  assert.deepEqual(table.map((r) => r.windowMs), [10_000, 20_000, 30_000, 60_000, 120_000]);
  for (const r of table) {
    assert.equal(r.falseTrips, 0);
    assert.equal(r.missed, 0);
    assert.ok(Number.isFinite(r.cost));
  }
  assert.equal(selectWindow(table).windowMs, 20_000); // 成本并列时取最短窗
});

test('同一份记录两次评估结果完全一致（标定/对比的确定性）', () => {
  const h = generateHistory();
  const o1 = evaluateHistory(h, 'zoned', { ratioThreshold: 0.5 });
  const o2 = evaluateHistory(h, 'zoned', { ratioThreshold: 0.5 });
  assert.equal(JSON.stringify(o1), JSON.stringify(o2));
});

test('全局 vs 分区对比：分区误判率 0 且显著低于全局绝对数门', () => {
  const h = generateHistory();
  const cmp = comparePolicies(h, {
    zonedOptions: { windowMs: 30_000, ratioThreshold: 0.5, probeRatio: 0.3 },
    globalOptions: { windowMs: 30_000, failThreshold: 3 },
  });
  assert.equal(cmp.zoned.falseTrips, 0);
  assert.equal(cmp.zoned.falsePositiveRate, 0);
  assert.equal(cmp.zoned.detectedOutages, 14);
  assert.equal(cmp.global.falseTrips, 8);
  assert.ok(cmp.global.falsePositiveRate > 0.1);
  assert.equal(cmp.global.detectedOutages, 14);
  // 爆炸半径：全局每次都是 20，分区最大只到 7（b/c 区）
  assert.equal(cmp.global.blastInstances.max, 20);
  assert.ok(cmp.zoned.blastInstances.max <= 7);
  assert.ok(cmp.zoned.blastInstances.max < cmp.global.blastInstances.max);
});

test('头条记录单集回放：分区 154.1s 比例恢复，全局 24.1s 单点恢复', () => {
  const h = generateHistory();
  const head = h.episodes.find((e) => e.id === 'INCIDENT-2026-12-08');
  const z = simulateEpisode(head, 'zoned', { zoneSizes: h.meta.zoneSizes, ratioThreshold: 0.5, probeRatio: 0.3 });
  assert.equal(z.tripped, true);
  assert.deepEqual(z.openScopes, ['a']);
  assert.equal(z.blastInstances, 6);
  assert.equal(z.closeAt, head.start + 154_100); // 绝对时间戳 = 记录起点 + 相对偏移
  const g = simulateEpisode(head, 'global', { zoneSizes: h.meta.zoneSizes, failThreshold: 3 });
  assert.equal(g.tripped, true);
  assert.deepEqual(g.openScopes, ['*']);
  assert.equal(g.blastInstances, 20);
  assert.equal(g.closeAt, head.start + 24_100);
});

test('跨区抖动 MIX-001：全局误熔而分区不熔', () => {
  const h = generateHistory();
  const mix = h.episodes.find((e) => e.id === 'MIX-001');
  const g = simulateEpisode(mix, 'global', { zoneSizes: h.meta.zoneSizes });
  const z = simulateEpisode(mix, 'zoned', { zoneSizes: h.meta.zoneSizes, ratioThreshold: 0.5 });
  assert.equal(g.tripped, true);
  assert.equal(z.tripped, false);
});
