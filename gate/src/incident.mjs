// 头条事故（2026-12-08 机房抖动）的确定性重放场景。
// 仓库里没有当时的完整日志，这里用叙述给出的事实参数（20 实例/3 区、
// a 区 6 实例、首波 3 个超时、a-1 最快 20s 恢复、a-2/a-3 分别 150s/240s）
// 构造两份自洽的重放日志：
//   buildZonedIncidentLog  —— 修正后的分区比例门 + 30% 比例探针
//   buildGlobalIncidentLog  —— 事故前的全局绝对数门 + 单点探针，
//                              并按“过早恢复→流量压回冷启动区→新一波超时→再熔断”
//                              的确定性级联模型重建 40 分钟抖动周期。
// 两份日志都是固定常量生成、无随机数，可用于双跑一致性验证。

import { replayLog } from './replay.mjs';
import { selectProbeTargets } from './zoned.mjs';

export const INCIDENT_OPTIONS = {
  windowMs: 30_000,
  anchor: 0,
  ratioThreshold: 0.5,
  probeRatio: 0.3,
  failThreshold: 3,
  zoneSizes: { a: 6, b: 7, c: 7 },
};

export const INCIDENT_RECOVERY = Object.freeze({ 'a-1': 20_000, 'a-2': 150_000, 'a-3': 240_000 });
export const INCIDENT_TRIP_T = 4_100; // 第 3 个实例超时到达的时刻
export const CASCADE_HORIZON_MS = 40 * 60_000; // 叙述中的全站熔断时长
const FIRST_PROBE_T = INCIDENT_TRIP_T + 10_000; // 熔断后 10s 开始探针
const PROBE_INTERVAL = 5_000;
const ZONE_A_IDS = Array.from({ length: 6 }, (_, i) => `a-${i + 1}`);

// 首波事实：三个实例先后超时，外加重试超时（对应“几十次超时”的量级来源）。
function onsetEntries() {
  return [
    { t: 1_200, type: 'request', zone: 'a', instance: 'a-1', ok: false },
    { t: 2_600, type: 'request', zone: 'a', instance: 'a-2', ok: false },
    { t: 4_100, type: 'request', zone: 'a', instance: 'a-3', ok: false },
    { t: 5_000, type: 'request', zone: 'a', instance: 'a-1', ok: false },
    { t: 6_300, type: 'request', zone: 'a', instance: 'a-2', ok: false },
    { t: 7_800, type: 'request', zone: 'a', instance: 'a-3', ok: false },
  ];
}

// 事实观测的延续：受影响实例在各自自然恢复前每 5s 一次超时。
function factualTailEntries() {
  const entries = [];
  for (const id of ['a-1', 'a-2', 'a-3']) {
    const rec = INCIDENT_RECOVERY[id];
    for (let t = 5_000; t < rec; t += PROBE_INTERVAL) {
      entries.push({ t, type: 'request', zone: 'a', instance: id, ok: false });
    }
  }
  return entries;
}

// 修正方案日志：分区门在 4.1s 只熔 a 区；比例探针取样 [a-1, a-2]
// （ceil(0.3*6)=2，覆盖 33%），两轮都通（a-2 在 150s 恢复）后于 ~154s 关闸。
export function buildZonedIncidentLog() {
  const entries = [...onsetEntries(), ...factualTailEntries()];
  const targets = selectProbeTargets({ zoneIds: ZONE_A_IDS, failedIds: ['a-1', 'a-2', 'a-3'], minRatio: 0.3 });
  for (let k = 0; k < 80; k += 1) {
    const t = FIRST_PROBE_T + k * PROBE_INTERVAL;
    if (t > 420_000) break;
    entries.push({
      t,
      type: 'probe',
      policy: 'zoned',
      zone: 'a',
      results: targets.map((id) => ({ instance: id, ok: t >= INCIDENT_RECOVERY[id] })),
    });
  }
  return entries;
}

// 事故前方案日志：全局门在 4.1s 对全部 20 实例熔断；单点探针固定探 a-1
// （注册表字典序第一，恰好是恢复最快的实例），24.1s 探通即全局恢复；
// 6s 后级联突发（a-2/a-3 仍冷启动，外加 a-4/a-5 被流量压垮）凑够 3 个
// 不同失败实例再次全局熔断，如此在 40 分钟窗口内周期反复。
export function buildGlobalIncidentLog() {
  const entries = [...onsetEntries()];
  const probeSlots = [];
  for (let t = FIRST_PROBE_T; t <= CASCADE_HORIZON_MS; t += PROBE_INTERVAL) {
    probeSlots.push(t);
    entries.push({
      t,
      type: 'probe',
      policy: 'global',
      results: [{ instance: 'a-1', ok: t >= INCIDENT_RECOVERY['a-1'] }],
    });
  }
  const burstIds = ['a-2', 'a-3', 'a-4', 'a-5'];
  let closeT = FIRST_PROBE_T + 2 * PROBE_INTERVAL; // 第一个探通槽：24.1s
  let guard = 0;
  while (closeT + 6_000 < CASCADE_HORIZON_MS && guard < 1_000) {
    guard += 1;
    const burstT = closeT + 6_000; // 过早恢复后 6s 流量压回
    burstIds.forEach((id, j) => {
      entries.push({ t: burstT + j * 900, type: 'request', zone: 'a', instance: id, ok: false });
    });
    const reTripEstimate = burstT + 2 * 900; // 第 3 个不同实例触发阈值
    const nextSlot = probeSlots.find((t) => t >= reTripEstimate);
    if (nextSlot == null) break;
    closeT = nextSlot; // 下一个固定探针槽再次单点探通 → 全局关闭
  }
  return entries;
}

export function replayIncident(policy) {
  const log = policy === 'global' ? buildGlobalIncidentLog() : buildZonedIncidentLog();
  return { log, result: replayLog(log, policy, INCIDENT_OPTIONS) };
}

// 从重放轨迹提炼报告用的关键数字。
export function summarizeIncident({ log, result }) {
  const opens = result.trace.filter((d) => d.action === 'open');
  const closes = result.trace.filter((d) => d.action === 'close');
  const probeFails = result.trace.filter((d) => d.action === 'probe-fail').length;
  const timeoutEntries = log.filter((e) => e.type === 'request' && e.ok === false).length;
  return {
    policy: result.policy,
    logEntries: log.length,
    timeoutObservations: timeoutEntries,
    openCount: opens.length,
    closeCount: closes.length,
    probeFailRounds: probeFails,
    firstOpenAt: opens.length ? opens[0].t : null,
    firstOpenScope: opens.length ? (opens[0].scope ?? opens[0].zone) : null,
    firstOpenBlast: opens.length ? (opens[0].fleet ?? opens[0].size) : null,
    lastCloseAt: closes.length ? closes[closes.length - 1].t : null,
    stableAfterMs: closes.length ? closes[closes.length - 1].t : null,
    scopesOpened: [...new Set(opens.map((d) => d.scope ?? d.zone))],
  };
}
