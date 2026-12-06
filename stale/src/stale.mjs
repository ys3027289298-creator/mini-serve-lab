
// 陈旧内容策略：可容忍的过期、后台刷新、过期即错
export function decide(age, { freshMs = 60000, staleMs = 300000 } = {}) {
  if (age < freshMs) return { state: "fresh" };
  if (age < freshMs + staleMs) return { state: "stale", canServe: true };
  return { state: "expired", canServe: false };
}

// 刷新去重：同一份内容只允许一个后台刷新在跑
export function createRefresher() {
  const running = new Set();
  return {
    shouldRefresh(key) {
      if (running.has(key)) return false;
      running.add(key);
      return true;
    },
    done(key) { running.delete(key); },
    get size() { return running.size; },
  };
}

// 陈旧可服务的前提：降级响应要打标记，客户端才知道这是旧的
export function headersFor(state, ageSeconds) {
  const h = {};
  if (state === "stale") {
    h["warning"] = `110 - "Response is stale"`;
    h["age"] = String(Math.floor(ageSeconds));
  }
  return h;
}

// 不可容忍的场景：涉及金额或权限时必须回源
export function mustRevalidate(path) {
  return /^\/(pay|order|account|admin)\b/.test(String(path ?? ""));
}
