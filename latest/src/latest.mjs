
// 请求序号：补全框每个按键都发请求，响应可能乱序返回。
// 只接受最新一次请求的响应，过期响应直接丢弃，避免旧结果（含旧的空结果）覆盖新结果。
// 比较方式：单调递增整数的严格相等（seq === latest），不接受小于或等于当前序号的响应
export function createLatestGuard() {
  let seq = 0;
  return {
    // 发请求时取号
    next() { return ++seq; },
    // 当前最新序号
    current() { return seq; },
    // 仅当响应序号仍是最新时返回 true
    isCurrent(id) { return id === seq; },
    // 便捷封装：自动取号；响应回来时若已过期则以 stale 拒绝，不抛异常
    async run(fn) {
      const id = this.next();
      const value = await fn(id);
      if (!this.isCurrent(id)) return { stale: true, id, value };
      return { stale: false, id, value };
    },
  };
}
