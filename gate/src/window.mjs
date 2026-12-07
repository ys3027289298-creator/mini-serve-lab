// 固定起点的统计窗口。
// 桶边界只由事件时间 t、窗口长度 windowMs 和固定锚点 anchor 决定：
//   bucketStart(t) = anchor + floor((t - anchor) / windowMs) * windowMs
// 判定路径不读墙上时钟、不用随机数；同一条故障记录重放任意次，
// 桶划分与熔断判定逐次一致。事故里“同一故障重放两次判定不同”，
// 根因就是滑动窗口起点随处理时刻漂移；这里用锚点对齐的定长桶消除它。

export function bucketStart(t, windowMs, anchor = 0) {
  if (typeof t !== 'number' || !Number.isFinite(t)) throw new TypeError('t 必须是有限数字时间戳');
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError('windowMs 必须为正数');
  return anchor + Math.floor((t - anchor) / windowMs) * windowMs;
}

export function bucketEnd(t, windowMs, anchor = 0) {
  return bucketStart(t, windowMs, anchor) + windowMs;
}

// 单个桶内、单个作用域（全局为 '*'，分区为可用区 id）的计数。
// 失败判据：ok === false，即一次请求超时就把该实例计入本桶失败集合。
export function emptyBucketStat() {
  return { failed: new Set(), instances: new Set(), timeoutEvents: 0, events: 0 };
}

export function addObservation(stat, event) {
  stat.events += 1;
  if (event.instance != null) stat.instances.add(event.instance);
  if (event.ok === false) {
    stat.timeoutEvents += 1;
    if (event.instance != null) stat.failed.add(event.instance);
  }
  return stat;
}

// 整段事件流的确定性聚合：bucketStart -> Map(scope -> stat)。
// 时间相同时保持输入顺序（V8 的 sort 稳定），不依赖任何外部状态。
export function aggregateByBucket(events, { windowMs, anchor = 0, scopeOf = (e) => e.zone ?? '*' } = {}) {
  const buckets = new Map();
  const ordered = [...events].sort((a, b) => a.t - b.t);
  for (const event of ordered) {
    const b = bucketStart(event.t, windowMs, anchor);
    let byScope = buckets.get(b);
    if (!byScope) {
      byScope = new Map();
      buckets.set(b, byScope);
    }
    const scope = scopeOf(event);
    let stat = byScope.get(scope);
    if (!stat) {
      stat = emptyBucketStat();
      byScope.set(scope, stat);
    }
    addObservation(stat, event);
  }
  return buckets;
}
