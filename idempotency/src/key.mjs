
// 客户端幂等键：在「用户点击下单」那一刻生成一次。
// 键是 128bit 随机数（crypto.randomUUID），不含时间戳、不读系统时钟——
// 否则用户改系统时间会让同一个业务动作在不同时刻算出不同的键，幂等直接失效。
import { randomUUID } from 'node:crypto';

export const KEY_PREFIX = 'idem_';

// 生成一个客户端幂等键。rng 可注入（测试用确定性伪随机）；默认走密码学随机。
export function generateIdempotencyKey({ rng = randomUUID } = {}) {
  const uuid = typeof rng === 'function' ? rng() : randomUUID();
  return `${KEY_PREFIX}${uuid}`;
}

// 一次「点击下单」产生的意图。键只存这一个事实；clickedAt 之类的时间元数据
// 即使存在也绝不参与键的构造（这里干脆不放，避免任何时钟耦合）。
export function createOrderIntent({ key = generateIdempotencyKey() } = {}) {
  return Object.freeze({ idempotencyKey: key });
}

// 意图持久化适配器：语义对齐浏览器 sessionStorage（JSON 字符串、按标签页会话保留）。
// 刷新页面后新的客户端实例用同一个 storage 即可恢复点击时生成的键。
export function createIntentStorage() {
  const bag = new Map();
  return {
    save(intent) {
      bag.set('order-intent', JSON.stringify(intent));
    },
    load() {
      const raw = bag.get('order-intent');
      return raw == null ? null : JSON.parse(raw);
    },
    clear() {
      bag.delete('order-intent');
    },
    // 测试辅助：模拟「刷新后存储还在、内存状态清空」
    dump() {
      return [...bag.entries()];
    },
  };
}

// 从持久化存储恢复意图（页面刷新后的新实例调用）。
export function restoreOrderIntent(storage) {
  return storage?.load?.() ?? null;
}
