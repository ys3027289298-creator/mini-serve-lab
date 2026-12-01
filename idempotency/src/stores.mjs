
// 幂等键的两种存放位置对照：
//
// 1. createDbUniqueStore —— 数据库唯一索引（idempotency_keys.key PRIMARY KEY/UNIQUE）。
//    begin 等价于一次原子条件 INSERT：唯一索引是线性化点，并发同键只有一个赢者，
//    输者读到赢者留下的 running/done 行。强一致、持久；代价是每单多一次索引写。
//
// 2. createCacheTtlStore —— 缓存 + 过期（Redis 风格，内存 Map 模拟）。
//    mode 'nx'     : 单条原子 SET key NX PX ttl（正确的缓存幂等写法，并发不重）；
//    mode 'getset' : 常规 cache-aside 两段式 GET 判存在再 SET（GET/SET 之间有
//                    RTT 缺口，缓存击穿/并发同键时多个请求会同时判定 miss -> 重复下单）。
//    缓存是易失的：重启/内存压力淘汰/TTL 击穿都会丢键，漏重率实验里显式注入这些故障。
//
// 两个 store 的状态转移语义一致：begin -> claimed | running | done；commit -> done；
// fail -> 删除（执行失败释放键，允许同键重试）；poll 读当前状态。
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function delayFactory({ latency = {}, sleep = defaultSleep, io }) {
  return async (op) => {
    if (typeof io === 'function') {
      await io(op); // 基准/测试可注入零延迟或自定义故障
      return;
    }
    const ms = typeof latency[op] === 'number' ? latency[op] : 0;
    if (ms > 0) await sleep(ms); // 建模的存储 RTT（ms）
  };
}

function runningRow(key, t, ttlMs) {
  return { key, state: 'running', result: null, orderId: null, createdAt: t, expiresAt: t + ttlMs };
}

// ---------- 方案 A：数据库唯一索引 ----------
export function createDbUniqueStore(options = {}) {
  const {
    ttlMs = 4400,
    now = () => Date.now(),
    latency = { begin: 1.2, commit: 0.8, poll: 0.4, fail: 0.6 },
    sleep,
    io,
  } = options;
  const delay = delayFactory({ latency, sleep, io });
  const rows = new Map();
  const stats = { beginCalls: 0, insertWrites: 0, updateWrites: 0, deleteWrites: 0, uniqueConflicts: 0, claims: 0 };

  // 唯一索引的线性化点：模拟 INSERT ... ON CONFLICT(key) 条件处理。
  // 同步执行：两个并发 begin 的异步 RTT 结束后，各自在这里原子地重读当前行并裁决。
  function linearClaim(key) {
    const t = now();
    const cur = rows.get(key);
    if (cur && cur.expiresAt > t) {
      stats.uniqueConflicts += 1;
      if (cur.state === 'done') {
        return { status: 'done', result: cur.result, orderId: cur.orderId };
      }
      return { status: 'running' };
    }
    // 无行或旧行已过期：条件 upsert 的赢者唯一（过期行被本次 claim 原子替换）
    rows.set(key, runningRow(key, t, ttlMs));
    stats.claims += 1;
    return { status: 'claimed' };
  }

  return {
    kind: 'db-unique-index',
    durable: true,
    stats: () => ({ ...stats, rowCount: rows.size }),
    async begin(key) {
      stats.beginCalls += 1;
      stats.insertWrites += 1; // 每单多出来的那次唯一索引写
      await delay('begin');
      return linearClaim(key);
    },
    async commit(key, result) {
      stats.updateWrites += 1;
      await delay('commit');
      const row = rows.get(key);
      if (row) {
        row.state = 'done';
        row.result = result;
        row.orderId = result?.orderId ?? row.orderId;
      }
    },
    async fail(key) {
      stats.deleteWrites += 1;
      await delay('fail');
      rows.delete(key);
    },
    async poll(key) {
      await delay('poll');
      const row = rows.get(key);
      if (!row || row.expiresAt <= now()) return null;
      return { state: row.state, result: row.result, orderId: row.orderId };
    },
    // DB 持久，缓存式清空/淘汰对它无效（故障注入对照用）
    flush() {
      return false;
    },
    evict() {
      return false;
    },
    size: () => rows.size,
  };
}

// ---------- 方案 B：缓存 + TTL ----------
export function createCacheTtlStore(options = {}) {
  const {
    ttlMs = 4400,
    now = () => Date.now(),
    mode = 'nx', // 'nx' | 'getset'
    latency = { get: 0.2, set: 0.2 },
    sleep,
    io,
    rng = Math.random,
  } = options;
  const delay = delayFactory({ latency, sleep, io });
  const data = new Map();
  const stats = {
    gets: 0, sets: 0, nxWins: 0, nxFails: 0, getsetMisses: 0,
    getsetClaims: 0, evictions: 0, flushes: 0,
  };

  function freshRow(key, t) {
    const row = data.get(key);
    return row && row.expiresAt > t ? row : null;
  }

  function hitDecision(row) {
    if (row.state === 'done') return { status: 'done', result: row.result, orderId: row.orderId };
    return { status: 'running' };
  }

  return {
    kind: `cache-ttl-${mode}`,
    durable: false,
    mode,
    stats: () => ({ ...stats, keyCount: data.size }),
    async begin(key) {
      if (mode === 'nx') {
        // 原子 SET key value NX PX ttl：单次 RTT，服务端单线程裁决
        stats.sets += 1;
        await delay('set');
        const t = now();
        const cur = freshRow(key, t);
        if (cur) {
          stats.nxFails += 1;
          return hitDecision(cur);
        }
        data.set(key, runningRow(key, t, ttlMs));
        stats.nxWins += 1;
        return { status: 'claimed' };
      }

      // 两段式 cache-aside：先 GET，判定 miss 后再 SET。
      // 两次存储调用之间存在 await 缺口，并发同键的多个请求会全部通过 miss 判定。
      stats.gets += 1;
      await delay('get');
      const cur = freshRow(key, now());
      if (cur) return hitDecision(cur);

      stats.getsetMisses += 1;
      stats.sets += 1;
      await delay('set');
      // 非原子点：每个并发请求走到这里都会覆盖写并各自声称 claimed
      data.set(key, runningRow(key, now(), ttlMs));
      stats.getsetClaims += 1;
      return { status: 'claimed' };
    },
    async commit(key, result) {
      stats.sets += 1;
      await delay('set');
      const row = data.get(key);
      if (row) {
        row.state = 'done';
        row.result = result;
        row.orderId = result?.orderId ?? row.orderId;
      } else {
        // 键已被淘汰/过期：commit 无的放矢（真实系统里结果应回写并续期）
        data.set(key, { ...runningRow(key, now(), ttlMs), state: 'done', result, orderId: result?.orderId ?? null });
      }
    },
    async fail(key) {
      await delay('set');
      data.delete(key);
    },
    async poll(key) {
      await delay('get');
      const row = freshRow(key, now());
      if (!row) return null;
      return { state: row.state, result: row.result, orderId: row.orderId };
    },
    // 故障模型：缓存重启 / 整体失效（击穿的极端形态）
    flush() {
      data.clear();
      stats.flushes += 1;
      return true;
    },
    // 故障模型：内存压力下按随机键淘汰（热键也可能被淘汰）
    evictRandom() {
      const keys = [...data.keys()];
      if (keys.length === 0) return null;
      const idx = Math.min(keys.length - 1, Math.floor(rng() * keys.length));
      const key = keys[idx];
      data.delete(key);
      stats.evictions += 1;
      return key;
    },
    size: () => data.size,
  };
}
