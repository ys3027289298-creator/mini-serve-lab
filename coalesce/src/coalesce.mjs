
// 请求合并：同期请求去重、结果共享、错误传播
export function createCoalescer() {
  const inflight = new Map();
  let calls = 0;
  return {
    // 同一个键的并发请求只真发一次，其余等同一个结果
    async run(key, fn) {
      if (inflight.has(key)) return inflight.get(key);
      calls++;
      const p = (async () => {
        try { return await fn(); }
        finally { inflight.delete(key); }
      })();
      inflight.set(key, p);
      return p;
    },
    get calls() { return calls; },
    get size() { return inflight.size; },
  };
}

// 批量合并：一小段时间内到达的请求合成一次批量查询
export function createBatcher(fn, { windowMs = 10, now = () => Date.now() } = {}) {
  let batch = [];
  let timer = null;
  return {
    add(key) {
      return new Promise((resolve, reject) => {
        batch.push({ key, resolve, reject });
        if (timer === null) {
          timer = setTimeout(async () => {
            const items = batch;
            batch = []; timer = null;
            try {
              const map = await fn(items.map((x) => x.key));
              for (const it of items) {
                if (map.has(it.key)) it.resolve(map.get(it.key));
                else it.reject(new Error('missing:' + it.key));
              }
            } catch (e) {
              for (const it of items) it.reject(e);
            }
          }, windowMs);
        }
      });
    },
    get pending() { return batch.length; },
  };
}

// 键的构造：只有参数完全一样才能合并，顺序不同要先排序
export function keyOf(parts) {
  return JSON.stringify(parts, Object.keys(parts ?? {}).sort());
}
