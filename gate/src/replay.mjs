// 确定性日志重放驱动器。
// 输入是一条有序事件日志，条目两类：
//   { t, type:'request', zone, instance, ok }
//   { t, type:'probe', policy?:'global'|'zoned', zone?, results:[{instance, ok}] }
// 驱动器本身没有时钟、没有随机数、不做异步等待；同一个日志在同一策略、
// 同一参数下重放两次，breaker.trace 必须深相等——这是“同故障同判定”的
// 可执行验证入口。
//
// 注意：统计窗口起点锚定在 t=0（或配置 anchor），所以判定只取决于日志内容
// 和条目携带的时间戳，与“什么时候跑这次重放”无关。

import { createZonedBreaker } from './zoned.mjs';
import { createGlobalBreaker } from './global.mjs';

export function createBreaker(policy, options = {}) {
  if (policy === 'global') return createGlobalBreaker(options);
  if (policy === 'zoned') return createZonedBreaker(options);
  throw new RangeError(`未知策略: ${policy}（应为 global 或 zoned）`);
}

export function replayLog(entries, policy, options = {}) {
  const breaker = createBreaker(policy, options);
  // 稳定排序：同时间戳保持日志中的原始先后。
  const ordered = [...entries].sort((a, b) => a.t - b.t);
  for (const entry of ordered) {
    if (entry.type === 'probe') {
      if (entry.policy && entry.policy !== policy) continue;
      if (policy === 'global') {
        breaker.probeRound(entry.t, entry.results ?? []);
      } else {
        breaker.probeRound(entry.zone, entry.t, entry.results ?? []);
      }
    } else {
      breaker.record(entry);
      breaker.evaluate(entry.t);
    }
  }
  return { policy, breaker, trace: breaker.trace };
}

// 深比较两条决策轨迹（用于重放一致性测试与报告）。
export function sameTrace(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
