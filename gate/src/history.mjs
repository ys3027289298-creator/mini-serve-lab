// 过去半年故障记录的确定性生成器（仓库中没有原始监控日志，
// 这里按事故叙述给出的拓扑与参数构造一份可复现的标注记录，
// 供阈值标定与全局/分区对比重放；种子固定，generateHistory() 两次结果深相等）。
//
// 拓扑：20 个实例分布在 3 个可用区 —— a 区 6 个（事故区），b/c 区各 7 个。
// 记录分三类：
//   jitter  ：机房网络抖动，单区少量实例短时超时（真实的瞬时扰动，不应熔断）
//   mixed   ：跨区小幅抖动（用于检验全局绝对数会把多区小抖动凑成 3）
//   outage  ：真实的单区大面积故障（分区门应当捕获），末尾是 2026-12-08 头条事故

export const SEED = 20261208;
export const DAY_MS = 86_400_000;
// 2026-06-01T00:00:00Z（2026-01-01 = 1767225600000，再加 151 天）
export const HISTORY_START = 1_780_272_000_000;
export const HISTORY_DAYS = 190; // 到 2026-12-08
export const DEFAULT_WINDOW_MS = 30_000;

export const FLEET_ZONE_SIZES = Object.freeze({ a: 6, b: 7, c: 7 });

// 确定性 PRNG（mulberry32）：生成器不使用 Math.random / Date.now，
// 保证同一种子产出同一份记录。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function fleetZones(sizes = FLEET_ZONE_SIZES) {
  const zones = {};
  for (const [zone, n] of Object.entries(sizes)) {
    zones[zone] = Array.from({ length: n }, (_, i) => `${zone}-${i + 1}`);
  }
  return zones;
}

function pickDistinctSorted(rnd, ids, n) {
  const arr = [...ids];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, n).sort();
}

function episodeBase({ id, label, zone, start, affected, recoveredAt, events, tags = [] }) {
  events.sort((a, b) => a.t - b.t);
  return { id, label, zone, start, affected: [...affected].sort(), recoveredAt, events, tags };
}

export function generateHistory({ seed = SEED, start = HISTORY_START, days = HISTORY_DAYS } = {}) {
  const rnd = mulberry32(seed);
  const zones = fleetZones();
  const episodes = [];

  // 1) 单区网络抖动：48 起。a 区每次最多 2 个实例受影响（2/6=1/3），
  //    b/c 区每次最多 3 个（3/7≈0.43）——都低于一半比例门槛。
  const JITTER_COUNT = 48;
  for (let i = 0; i < JITTER_COUNT; i += 1) {
    const day = 2 + Math.floor((i / JITTER_COUNT) * (days - 4)) + Math.floor(rnd() * 2);
    const startT = start
      + day * DAY_MS
      + Math.floor(rnd() * 24) * 3_600_000
      + Math.floor(rnd() * 60) * 60_000
      + Math.floor(rnd() * 60) * 1_000;
    const zr = rnd();
    const zone = zr < 0.34 ? 'a' : zr < 0.67 ? 'b' : 'c';
    const size = FLEET_ZONE_SIZES[zone];
    const maxAffected = zone === 'a' ? 2 : 3;
    const n = 1 + Math.floor(rnd() * maxAffected);
    const affected = pickDistinctSorted(rnd, zones[zone], n);
    const span = 4_000 + Math.floor(rnd() * 16_000); // 突发集中在 4–20 秒
    const recoveredAt = {};
    const events = [];
    for (const id of affected) {
      recoveredAt[id] = startT + 20_000 + Math.floor(rnd() * 120_000);
      const repeats = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < repeats; k += 1) {
        events.push({ t: startT + Math.floor(rnd() * span), zone, instance: id, ok: false });
      }
    }
    episodes.push(episodeBase({
      id: `JIT-${String(i + 1).padStart(3, '0')}`, label: 'jitter', zone,
      start: startT, affected, recoveredAt, events, tags: ['network-jitter'],
    }));
  }

  // 2) 跨区小幅抖动：3 起。每区只挂 1–2 个，但全局去重后达到绝对阈值 3，
  //    旧的全局绝对数门会误熔，分区比例门不会。
  const mixedSpecs = [
    { id: 'MIX-001', day: 18, offset: 3_600_000, spec: [['a', 'a-1', 1_000], ['a', 'a-2', 2_000], ['b', 'b-1', 3_000]] },
    { id: 'MIX-002', day: 64, offset: 5 * 3_600_000 + 12 * 60_000, spec: [['a', 'a-3', 1_200], ['c', 'c-2', 2_400], ['c', 'c-3', 3_600]] },
    { id: 'MIX-003', day: 121, offset: 9 * 3_600_000 + 40 * 60_000, spec: [['a', 'a-4', 900], ['b', 'b-2', 1_800], ['c', 'c-1', 2_700], ['c', 'c-2', 3_600]] },
  ];
  for (const m of mixedSpecs) {
    const startT = start + m.day * DAY_MS + m.offset;
    const affected = [...new Set(m.spec.map(([, id]) => id))];
    const recoveredAt = {};
    const events = m.spec.map(([zone, id, off]) => {
      recoveredAt[id] = startT + 45_000;
      return { t: startT + off, zone, instance: id, ok: false };
    });
    episodes.push(episodeBase({
      id: m.id, label: 'jitter', zone: 'mixed', start: startT,
      affected, recoveredAt, events, tags: ['cross-zone-jitter'],
    }));
  }

  // 3) 真实单区 outage：13 起常规 + 1 起头条。
  const OUTAGE_COUNT = 13;
  for (let i = 0; i < OUTAGE_COUNT; i += 1) {
    const day = 5 + Math.floor((i / OUTAGE_COUNT) * (days - 14)) + Math.floor(rnd() * 3);
    const startT = start
      + day * DAY_MS
      + Math.floor(rnd() * 24) * 3_600_000
      + Math.floor(rnd() * 60) * 60_000
      + Math.floor(rnd() * 60) * 1_000;
    const zr = rnd();
    const zone = zr < 0.34 ? 'a' : zr < 0.67 ? 'b' : 'c';
    const size = FLEET_ZONE_SIZES[zone];
    const minN = zone === 'a' ? 4 : 5; // 都超过一半
    const n = minN + Math.floor(rnd() * (size - minN + 1));
    const affected = pickDistinctSorted(rnd, zones[zone], n);
    const burstSpan = 5_000 + Math.floor(rnd() * 25_000);
    const recoveredAt = {};
    const events = [];
    for (const id of affected) {
      const recOffset = 60_000 + Math.floor(rnd() * 540_000); // 1–10 分钟陆续恢复
      recoveredAt[id] = startT + recOffset;
      const onsetRepeats = 1 + Math.floor(rnd() * 2);
      for (let k = 0; k < onsetRepeats; k += 1) {
        events.push({ t: startT + Math.floor(rnd() * burstSpan), zone, instance: id, ok: false });
      }
      // 恢复前每 5 秒持续超时观测（健康门窗口内始终能看到这些失败实例）
      for (let off = 5_000; off < recOffset; off += 5_000) {
        events.push({ t: startT + off, zone, instance: id, ok: false });
      }
    }
    episodes.push(episodeBase({
      id: `OUT-${String(i + 1).padStart(3, '0')}`, label: 'outage', zone,
      start: startT, affected, recoveredAt, events, tags: ['real-zone-outage'],
    }));
  }

  // 头条事故：2026-12-08 02:17，a 区机房网络抖动，首波 3 个实例超时
  // （3/6 正好一半），旧全局绝对数阈值 3 在第 3 个超时即触发全站熔断；
  // a-1 最快 20s 恢复（旧单点探针恰好探到它），a-2/a-3 分别 150s/240s 恢复。
  const headStart = start + (days - 1) * DAY_MS + 2 * 3_600_000 + 17 * 60_000;
  const headRecover = { 'a-1': headStart + 20_000, 'a-2': headStart + 150_000, 'a-3': headStart + 240_000 };
  const headEvents = [
    { t: headStart + 1_200, zone: 'a', instance: 'a-1', ok: false },
    { t: headStart + 2_600, zone: 'a', instance: 'a-2', ok: false },
    { t: headStart + 4_100, zone: 'a', instance: 'a-3', ok: false },
    { t: headStart + 5_000, zone: 'a', instance: 'a-1', ok: false },
    { t: headStart + 6_300, zone: 'a', instance: 'a-2', ok: false },
    { t: headStart + 7_800, zone: 'a', instance: 'a-3', ok: false },
  ];
  episodes.push(episodeBase({
    id: 'INCIDENT-2026-12-08', label: 'outage', zone: 'a',
    start: headStart, affected: ['a-1', 'a-2', 'a-3'],
    recoveredAt: headRecover, events: headEvents,
    tags: ['headline', 'az-jitter', 'postmortem'],
  }));

  episodes.sort((a, b) => a.start - b.start);
  const eventCount = episodes.reduce((n, ep) => n + ep.events.length, 0);
  const jitterCount = episodes.filter((e) => e.label === 'jitter').length;
  const outageCount = episodes.filter((e) => e.label === 'outage').length;

  return {
    meta: {
      dataset: 'gate-history-6m',
      seed,
      start,
      startIso: new Date(start).toISOString(),
      days,
      end: start + days * DAY_MS,
      endIso: new Date(start + days * DAY_MS).toISOString(),
      zoneSizes: FLEET_ZONE_SIZES,
      fleetInstances: Object.values(FLEET_ZONE_SIZES).reduce((a, b) => a + b, 0),
      defaultWindowMs: DEFAULT_WINDOW_MS,
      counts: { episodes: episodes.length, jitter: jitterCount, outage: outageCount, events: eventCount },
      note: '确定性合成记录，参数取自事故叙述（20 实例/3 区，a 区 6 实例，阈值 3，探针 1 实例）',
    },
    zones,
    episodes,
  };
}
