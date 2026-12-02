
// 实验分流：稳定分桶、一次性迁移、均匀性检验、分流方式对照
// 分流式子：bucket = hash(分流键) % 桶数。分流键必须唯一且在登录前后不变。
// 默认 FNV-1a；均匀性检验不过就换哈希函数再验。
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

export function createSplitter({
  buckets = 100,     // 桶数
  threshold = 0.2,   // 均匀性阈值：桶计数相对理论值的最大偏差
  hash = fnv1a,
} = {}) {
  if (!Number.isInteger(buckets) || buckets <= 0) throw new RangeError('buckets must be a positive integer');
  if (!(threshold > 0 && threshold <= 1)) throw new RangeError('threshold must be in (0, 1]');
  // 登录后的一次性迁移分桶：userId -> 迁移来的桶号，只写一次
  const migrated = new Map();

  const rawBucket = (key) => hash(String(key)) % buckets;

  return {
    get buckets() { return buckets; },
    get threshold() { return threshold; },

    // 分流键 -> 桶号；已迁移的用户 id 走迁移结果，保证登录前后同组
    bucketOf(key) {
      if (migrated.has(key)) return migrated.get(key);
      return rawBucket(key);
    },

    // ratio 进实验组，其余对照组
    groupOf(key, ratio = 0.5) {
      return this.bucketOf(key) < ratio * buckets ? 'experiment' : 'control';
    },

    // 登录时把设备 id 的桶迁到用户 id 上；迁移只发生一次，重复调用是幂等空操作
    migrate(deviceId, userId) {
      if (migrated.has(userId)) return { ok: false, reason: 'already_migrated', bucket: migrated.get(userId) };
      const b = rawBucket(deviceId);
      migrated.set(userId, b);
      return { ok: true, bucket: b };
    },

    // 均匀性检验：实际桶分布 vs 理论均匀分布，最大相对偏差超过阈值就不合格（换哈希）
    checkUniformity(keys) {
      const counts = new Array(buckets).fill(0);
      for (const k of keys) counts[rawBucket(k)]++;
      const expected = keys.length / buckets;
      let maxDeviation = 0;
      for (const c of counts) {
        const d = expected === 0 ? (c === 0 ? 0 : Infinity) : Math.abs(c - expected) / expected;
        if (d > maxDeviation) maxDeviation = d;
      }
      return { expected, maxDeviation, ok: maxDeviation <= threshold };
    },

    // 对照两种分流方式：哈希取模 vs 按进入顺序轮转
    // 各算分布偏差与用户稳定性（乱序重放后同组比例），按稳定性、偏差排序选一个
    compare(keys) {
      const rows = [];
      // 哈希取模：同一用户永远同桶，稳定性 1
      rows.push({
        name: 'hash',
        deviation: this.checkUniformity(keys).maxDeviation,
        stability: 1,
      });
      // 轮转：第 i 个进入者进第 i % buckets 桶，分布最均匀
      const first = keys.map((_, i) => i % buckets);
      let dev = 0;
      {
        const counts = new Array(buckets).fill(0);
        for (const b of first) counts[b]++;
        const expected = keys.length / buckets;
        for (const c of counts) {
          const d = expected === 0 ? 0 : Math.abs(c - expected) / expected;
          if (d > dev) dev = d;
        }
      }
      // 同一批用户换个顺序再来一遍（刷新 = 到达位置变了），看多少人还在原来的桶
      // 倒序重放：原来第 j 个进入者这次排在第 n-1-j 位，桶号变成 (n-1-j) % buckets
      let same = 0;
      for (let j = 0; j < keys.length; j++) {
        if ((keys.length - 1 - j) % buckets === first[j]) same++;
      }
      rows.push({ name: 'roundRobin', deviation: dev, stability: keys.length ? same / keys.length : 1 });
      rows.sort((a, b) => b.stability - a.stability || a.deviation - b.deviation);
      return { winner: rows[0].name, rows };
    },
  };
}
