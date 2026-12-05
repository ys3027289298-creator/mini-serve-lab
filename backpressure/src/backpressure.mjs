
// 背压：水位判定、暂停恢复、丢弃策略
export function watermark(buffered, { high = 80, low = 20, paused = false } = {}) {
  if (!paused && buffered >= high) return { paused: true, reason: 'high' };
  if (paused && buffered <= low) return { paused: false, reason: 'low' };
  return { paused, reason: 'hold' };
}

// 丢弃：满了之后丢新的还是丢旧的，取决于「旧数据是否还有价值」
export function drop(policy, queue, incoming) {
  if (policy === 'newest') return { queue, dropped: incoming };
  if (policy === 'oldest') {
    if (!queue.length) return { queue, dropped: incoming };
    return { queue: [...queue.slice(1), incoming], dropped: queue[0] };
  }
  return { queue: [...queue, incoming], dropped: null };
}

// 优先级：高优先级的永远不被丢
export function dropByPriority(queue, incoming, { max = 10 } = {}) {
  if (queue.length < max) return { queue: [...queue, incoming], dropped: null };
  const lru = queue.filter((x) => x.priority !== 'high')[0];
  if (!lru) return { queue, dropped: incoming };
  return { queue: [...queue.filter((x) => x !== lru), incoming], dropped: lru };
}

// 速率：消费者慢下来之后，生产者的实际速率由消费者决定
export function effectiveRate(produced, consumed, windowMs) {
  if (!(windowMs > 0)) return 0;
  return { produced: produced / windowMs * 1000, consumed: consumed / windowMs * 1000, backlog: produced - consumed };
}
