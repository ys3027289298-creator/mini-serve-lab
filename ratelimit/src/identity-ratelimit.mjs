// 身份键两层限流：限流键必须唯一标识「调用方」，不能把业务身份和网络地址混为一谈。
//
// 事故复盘（428 张同质工单）：
//   - 一个季度 428 张标题几乎一样的「请求过于频繁」工单，归在客服自建分类下；
//     按来源地址聚合，其中 391 张落在同一个地址；
//   - 那个地址属于一栋写字楼，楼里有家公司用了我们的服务；整栋楼共用一个出口，
//     一栋楼几百号人在系统眼里就是一个人；
//   - 旧限流键取来源地址，额度按单人设计，整栋楼平摊单人额度，谁都不够用。
//     问题不在额度大小，在键选错了。
//   修复与结论：
//   1) 键要能唯一标识调用方：登录之后用账号（业务身份），登录之前才用地址；
//   2) 换成账号键当天，那栋楼的用户没再报过，428 张变成 9 张；
//      剩下 9 张是真有一个人在刷接口；
//   3) 但只按账号限流，攻击者注册一批账号就能绕过——所以地址层保留，
//      只是额度调宽，宽度按一间办公室的常见人数算；
//   4) 两层各管一段：账号层管正常用户之间的隔离，阈值是「每秒几次」的紧窗口；
//      地址层管匿名调用的总闸、以及账号农场的聚合兜底，阈值是「每分钟几十次」
//      量级的宽窗口；两层的 limit 数值差约一个量级、窗口粒度差 60 倍；
//   5) 先后顺序固定「先判账号、再判地址」：细键层先判，账号层拒绝就短路返回，
//      否则登录用户会被同一出口下的楼内匿名流量在粗键层连带拖垮；
//   6) 整栋楼的地址层允许总量是一个乘积：单用户额度 × 并发用户数，
//      并发用户数由楼里实际人数 × 峰值比例定出。
//   7) 选键本质是两头权衡：键粗（地址）则安全但正常用户互相拖累（误伤率高）；
//      键细（账号）则隔离好但换账号即可绕（被绕概率高）。
//      本文件用纯算术模型把两套做法的误伤率与被绕比例各算一遍，按「哪个更疼」
//      加权挑方案；两层组合是同时压低两头的工程答案。
//
// 确定性约定：时间只走注入的 now；核心计算不使用 Math.random；
// 计数原语与缓存 INCR + EXPIRE 同构——计数在缓存里累加，过期时间与额度窗口对齐。

/** 限流层标识：细键（账号）与粗键（来源地址）。 */
export const LAYER_ACCOUNT = 'account';
export const LAYER_ADDRESS = 'address';

/** 调用方身份范围。 */
export const SCOPE_ACCOUNT = 'account';
export const SCOPE_ADDRESS = 'address';
export const SCOPE_ANONYMOUS = 'anonymous';

/**
 * 默认账号层策略：每秒几次的紧窗口，负责把「一个人刷接口」拦在秒级。
 * limit=5 / windowMs=1000 即每个账号每秒最多 5 次。
 */
export const DEFAULT_ACCOUNT_POLICY = Object.freeze({ limit: 5, windowMs: 1_000 });

/**
 * 默认地址层策略：每分钟几十次的宽窗口，是匿名调用的总闸与单出口粗粒度兜底。
 * 注意：写字楼这种多用户共享出口的场景，地址层额度应改用 officeAddressLimit
 * 按人数乘积放宽，而不是直接用这个单人量级的默认值。
 */
export const DEFAULT_ADDRESS_POLICY = Object.freeze({ limit: 60, windowMs: 60_000 });

/**
 * 归一化地址：去空白、去掉 IPv4-mapped IPv6 前缀（::ffff:）、十六进制字母小写，
 * 让 `::ffff:203.0.113.1` 与 `203.0.113.1` 落到同一个桶键。
 */
export function normalizeAddress(addr) {
  return String(addr ?? '')
    .trim()
    .replace(/^::ffff:/i, '')
    .toLowerCase();
}

function readHeader(headers, name) {
  if (!headers) return undefined;
  // Fetch/undici 的 Headers 或类 Headers 对象
  if (typeof headers.get === 'function') {
    try {
      const v = headers.get(name);
      if (v !== null && v !== undefined && v !== '') return String(v);
    } catch { /* 落到普通对象 */ }
  }
  if (typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0];
      return v;
    }
  }
  return undefined;
}

/**
 * 从请求中解析真实来源地址。代理后面不能只信 socket 地址（那是代理的地址）：
 * 优先级 req.ip（框架已按 trust proxy 处理）→ X-Forwarded-For 首跳
 * → X-Real-IP → socket/connection 的 remoteAddress。
 */
export function sourceAddressFromRequest(req) {
  if (!req || typeof req !== 'object') return undefined;
  if (typeof req.ip === 'string' && req.ip.trim()) return normalizeAddress(req.ip);
  const xff = readHeader(req.headers, 'x-forwarded-for');
  if (xff) {
    const first = String(xff).split(',')[0].trim();
    if (first) return normalizeAddress(first);
  }
  const realIp = readHeader(req.headers, 'x-real-ip');
  if (realIp && String(realIp).trim()) return normalizeAddress(realIp);
  const socket = req.socket ?? req.connection;
  const addr = socket?.remoteAddress;
  if (addr) return normalizeAddress(addr);
  return undefined;
}

function pickAccountId(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const candidates = [
    ctx.accountId,
    ctx.userId,
    ctx.uid,
    ctx.account?.id,
    ctx.account?.uid,
    ctx.user?.id,
    ctx.user?.uid,
    ctx.req?.accountId,
    ctx.req?.userId,
    ctx.req?.account?.id,
    ctx.req?.user?.id,
  ];
  for (const c of candidates) {
    if (c !== undefined && c !== null && String(c).trim() !== '') return String(c).trim();
  }
  return undefined;
}

/**
 * 解析限流键——本事故最核心的一条规则：
 * 键要能唯一标识一个调用方。登录之后用账号；登录之前才用地址；两者都没有归 anonymous。
 *
 * @returns {{scope:'account'|'address'|'anonymous', key:string, id:string, address?:string}}
 *   key 带命名空间前缀（account:/ip:/anonymous），防止账号 id 与 IP 字符串撞键。
 */
export function resolveCallerKey(ctx = {}) {
  const accountId = pickAccountId(ctx);
  const address = sourceAddressFromRequest(ctx) ?? (ctx.ip !== undefined ? normalizeAddress(ctx.ip) : undefined);
  if (accountId) {
    return { scope: SCOPE_ACCOUNT, key: `account:${accountId}`, id: accountId, address };
  }
  if (address) {
    return { scope: SCOPE_ADDRESS, key: `ip:${address}`, id: address, address };
  }
  return { scope: SCOPE_ANONYMOUS, key: 'anonymous', id: 'anonymous' };
}

/** 进程内窗口存储：确定性、无定时器；窗口是否过期由计数器按注入时钟判定。 */
export function createMemoryWindowStore() {
  const map = new Map();
  return {
    get(key) { return map.get(key); },
    set(key, entry) { map.set(key, entry); },
    delete(key) { return map.delete(key); },
    clear() { map.clear(); },
    get size() { return map.size; },
  };
}

/**
 * 给外部缓存存储（Redis 等）加键前缀，让两层计数器共用一个 store 也不会串键。
 * 存储契约：get(key) -> 窗口条目 { count, resetAt } | undefined；
 * set(key, entry, ttlMs)（ttlMs 为距窗口结束的剩余毫秒，对应缓存 EXPIRE）；
 * delete(key)。真实 Redis 实现可用 INCR+EXPIRE 原子替换 hit 的读改写。
 */
export function prefixWindowStore(store, prefix) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new TypeError('window store must implement get(key) and set(key, entry, ttlMs)');
  }
  const p = String(prefix ?? '');
  return {
    get: (key) => store.get(p + key),
    set: (key, entry, ttlMs) => store.set(p + key, entry, ttlMs),
    delete: (key) => (typeof store.delete === 'function' ? store.delete(p + key) : undefined),
    clear: () => (typeof store.clear === 'function' ? store.clear() : undefined),
    raw: store,
  };
}

/**
 * 固定窗口计数器（缓存计数模型）。
 *
 * 与「缓存里 INCR 累加、首次设置 EXPIRE、过期时间与额度窗口对齐」同构：
 *   - 每个键在窗口内累加 count（被拒的命中也累加，和 INCR 行为一致）；
 *   - 窗口条目带 resetAt = 窗口首次命中时刻 + windowMs，TTL 始终对齐窗口结束；
 *   - count <= limit 放行；否则拒绝，retryAfterMs 为距窗口重置的剩余时间；
 *   - 时钟越过 resetAt 后下一次命中开新窗口，计数归零。
 */
export function createFixedWindowCounter({ limit, windowMs, now = () => Date.now(), store } = {}) {
  if (!Number.isInteger(limit) || limit <= 0) throw new RangeError('limit must be a positive integer');
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('windowMs must be a positive finite number');
  }
  const backend = store ?? createMemoryWindowStore();

  return {
    kind: 'fixed-window',
    limit,
    windowMs,
    /** 记录一次命中；n 用于批量/权重计数。 */
    hit(key, n = 1) {
      const t = now();
      let entry = backend.get(key);
      if (!entry || t >= entry.resetAt) {
        entry = { count: 0, resetAt: t + windowMs };
      }
      entry.count += n;
      // TTL 取到窗口结束的剩余时间：过期点与额度窗口严格对齐。
      backend.set(key, entry, Math.max(0, entry.resetAt - t));
      const ok = entry.count <= limit;
      return {
        ok,
        count: entry.count,
        limit,
        windowMs,
        left: Math.max(0, limit - entry.count),
        resetAt: entry.resetAt,
        retryAfterMs: ok ? 0 : Math.max(0, entry.resetAt - t),
      };
    },
    /** 只读当前窗口状态（测试/观测用）；窗口已过期返回 null。 */
    peek(key) {
      const entry = backend.get(key);
      if (!entry) return null;
      const t = now();
      if (t >= entry.resetAt) return { count: 0, limit, resetAt: entry.resetAt, active: false };
      return { count: entry.count, limit, resetAt: entry.resetAt, active: true, left: Math.max(0, limit - entry.count) };
    },
    reset(key) {
      if (key === undefined) { backend.clear?.(); return; }
      backend.delete?.(key);
    },
    get store() { return backend; },
  };
}

function normalizePolicy(policy, layer) {
  if (policy === undefined || policy === null) return undefined;
  const { limit, windowMs } = policy;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(`${layer} policy.limit must be a positive integer`);
  }
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`${layer} policy.windowMs must be a positive finite number`);
  }
  return { limit, windowMs };
}

function publicLayerResult(r) {
  return {
    layer: r.layer,
    key: r.key,
    ok: r.ok,
    count: r.count,
    limit: r.limit,
    windowMs: r.windowMs,
    left: r.left,
    resetAt: r.resetAt,
    retryAfterMs: r.retryAfterMs,
  };
}

/**
 * 两层身份限流守卫。
 *
 * 判定顺序（事故结论，不可调换）：先账号层（细键、紧窗口），后地址层（粗键、宽窗口）。
 * 账号层只对已登录调用方生效；匿名调用方的身份就是地址，只走地址层
 * （地址也解析不到时归入共享 anonymous 桶，仍受地址层总闸约束）。
 * 已登录请求同样要过地址层——这是「攻击者注册一批账号绕开账号额度」的聚合兜底。
 * 任一层拒绝即短路返回，结果里的 `layer` 就是第一个失败的层；
 * 两层都通过才放行。被账号层拒绝的请求不再消耗地址层计数：
 * 它在细键层已被定性为单调用方滥用；而账号农场的每个账号都在账号额度内，
 * 会全部走到地址层，由粗键总闸收口。
 *
 * options:
 *   account   账号层策略 { limit, windowMs }，默认 DEFAULT_ACCOUNT_POLICY；传 false 关闭
 *   address   地址层策略 { limit, windowMs }，默认 DEFAULT_ADDRESS_POLICY；传 false 关闭
 *             写字楼场景请传 officeAddressLimit(...) 算出的放宽额度
 *   now       注入时钟（测试用）
 *   store     可选共享缓存存储；不传则两层各用进程内 Map
 */
export function createIdentityRateLimiter(options = {}) {
  const now = options.now ?? (() => Date.now());
  const sharedStore = options.store;
  const accountPolicy = normalizePolicy(
    options.account === false ? undefined : (options.account ?? DEFAULT_ACCOUNT_POLICY),
    LAYER_ACCOUNT,
  );
  const addressPolicy = normalizePolicy(
    options.address === false ? undefined : (options.address ?? DEFAULT_ADDRESS_POLICY),
    LAYER_ADDRESS,
  );
  if (!accountPolicy && !addressPolicy) {
    throw new RangeError('at least one of account/address layer must be enabled');
  }

  const accountStore = sharedStore ? prefixWindowStore(sharedStore, 'idrl:account:') : undefined;
  const addressStore = sharedStore ? prefixWindowStore(sharedStore, 'idrl:address:') : undefined;
  const accountCounter = accountPolicy
    ? createFixedWindowCounter({ ...accountPolicy, now, store: accountStore })
    : null;
  const addressCounter = addressPolicy
    ? createFixedWindowCounter({ ...addressPolicy, now, store: addressStore })
    : null;

  function buildDenial(layer, caller, r, traced) {
    const retryAfterMs = r.retryAfterMs;
    return {
      allowed: false,
      layer,
      scope: caller.scope,
      key: caller.key,
      accountId: caller.scope === SCOPE_ACCOUNT ? caller.id : null,
      address: caller.address ?? null,
      limit: r.limit,
      windowMs: r.windowMs,
      count: r.count,
      remaining: 0,
      resetAt: r.resetAt,
      retryAfterMs,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      message: rateLimitUserMessage({ layer, retryAfterMs }),
      layers: traced,
    };
  }

  function check(input = {}) {
    const caller = resolveCallerKey(input);
    const traced = [];

    // 第一层：账号（业务身份，细键）。顺序必须在地址之前。
    if (accountCounter && caller.scope === SCOPE_ACCOUNT) {
      const r = accountCounter.hit(caller.key);
      traced.push(publicLayerResult({ ...r, layer: LAYER_ACCOUNT, key: caller.key }));
      if (!r.ok) return buildDenial(LAYER_ACCOUNT, caller, r, traced);
    }

    // 第二层：来源地址（网络出口，粗键）。对登录与匿名请求都生效。
    if (addressCounter) {
      const addressKey = caller.address ? `ip:${caller.address}` : 'anonymous';
      const r = addressCounter.hit(addressKey);
      traced.push(publicLayerResult({ ...r, layer: LAYER_ADDRESS, key: addressKey }));
      if (!r.ok) return buildDenial(LAYER_ADDRESS, caller, r, traced);
    }

    return {
      allowed: true,
      layer: null,
      scope: caller.scope,
      key: caller.key,
      accountId: caller.scope === SCOPE_ACCOUNT ? caller.id : null,
      address: caller.address ?? null,
      retryAfterMs: 0,
      retryAfterSeconds: 0,
      message: null,
      layers: traced,
      // 兼容只看剩余配额的调用方：取最后一层（通常是地址层）的剩余。
      remaining: traced.length ? traced[traced.length - 1].left : null,
    };
  }

  return {
    check,
    /** 直接按解析后的上下文检查（check 的语义别名）。 */
    take: check,
    policies: { account: accountPolicy, address: addressPolicy },
    /** 观测某个账号桶的当前窗口状态。 */
    accountWindow(accountId) {
      if (!accountCounter || accountId === undefined || accountId === null) return null;
      return accountCounter.peek(`account:${String(accountId)}`);
    },
    /** 观测某个地址桶的当前窗口状态。 */
    addressWindow(address) {
      if (!addressCounter || address === undefined || address === null) return null;
      return addressCounter.peek(`ip:${normalizeAddress(address)}`);
    },
    /** 清空计数（测试/运维复位）；不传键清两层全部桶。 */
    reset(key) {
      if (key === undefined) {
        accountCounter?.reset();
        addressCounter?.reset();
        return;
      }
      // 允许直接传 resolveCallerKey 产出的 key 或裸 id。
      if (String(key).startsWith('account:')) accountCounter?.reset(key);
      else if (String(key).startsWith('ip:')) addressCounter?.reset(key);
      else {
        accountCounter?.reset(`account:${key}`);
        addressCounter?.reset(`ip:${normalizeAddress(key)}`);
      }
    },
  };
}

/**
 * 写字楼地址层额度测算：整栋楼的允许总量是一个乘积。
 *
 *   concurrentUsers = people × peakRatio   （实际人数 × 峰值并发比例）
 *   addressLimit    = perUserLimit × concurrentUsers
 *                   = perUserLimit × people × peakRatio
 *
 * 所有数量同在地址窗口的计数单位下（例如「次/分钟」）。
 * 取整默认向上取整：额度宁可多给一个计数，也不要在峰值边界误罚正常用户；
 * 返回 raw 保留未取整乘积以便核对。
 */
export function officeAddressLimit({ perUserLimit, people, peakRatio, rounding = Math.ceil } = {}) {
  if (typeof perUserLimit !== 'number' || !Number.isFinite(perUserLimit) || perUserLimit <= 0) {
    throw new RangeError('perUserLimit must be a positive finite number');
  }
  if (!Number.isInteger(people) || people <= 0) throw new RangeError('people must be a positive integer');
  if (typeof peakRatio !== 'number' || !Number.isFinite(peakRatio) || peakRatio <= 0 || peakRatio > 1) {
    throw new RangeError('peakRatio must be a finite number in (0, 1]');
  }
  if (typeof rounding !== 'function') throw new TypeError('rounding must be a function');
  const concurrentUsers = people * peakRatio;
  const raw = perUserLimit * concurrentUsers;
  const limit = rounding(raw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('rounded address limit must be a positive integer');
  }
  return { limit, raw, concurrentUsers, perUserLimit, people, peakRatio };
}

/** 窗口配额换算成每秒速率（规划模型用）：rate = limit / (windowMs / 1000)。 */
export function policyRatePerSec(policy) {
  if (!policy) return 0;
  return policy.limit / (policy.windowMs / 1000);
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));

function ratio(numerator, denominator) {
  if (!(denominator > 0)) return 0;
  return clamp01(numerator / denominator);
}

/**
 * 键策略代价模型：把「误伤率」和「被绕概率」各算一遍的确定性算术模型。
 *
 * 场景参数（速率统一为 次/秒）：
 *   people        共享同一出口的正常用户数（写字楼人数）
 *   peakRatio     峰值并发比例 → 并发用户 C = people × peakRatio
 *   normalRate    每个正常用户的峰值请求速率 u
 *   attackRate    单个攻击目标速率 v
 *   farmAccounts  攻击者可注册/控制的账号数 A（账号农场规模）
 *   accountPolicy / addressPolicy 两层窗口策略（用 policyRatePerSec 换算速率）
 *
 * 三个方案：
 *   address-only  粗键：所有请求按地址共用一个桶，配额是按单人设计的窄额度 Qa；
 *                 正常需求 D = C·u 超过 Qa 的部分被误拦（写字楼灾难）；
 *                 攻击者一个地址桶的穿过上限就是 Qa（注册账号不能放大它）。
 *   account-only  细键：登录后按账号分桶，每个正常用户独立额度 Qc；
 *                 正常用户只要 u ≤ Qc 就互不拖累（误伤≈0）；
 *                 攻击者用 A 个账号的聚合能力 A·Qc 绕过单账号额度。
 *   two-layer     两层组合：账号层先判 + 地址宽闸兜底；
 *                 正常误伤为两层超限比例的并集；
 *                 攻击者农场的穿过上限 = min(A·Qc, Qaddr)——
 *                 账号再多也被同一个出口的地址总量收口。
 *
 * 返回的比率是规划用的保守上限口径（不是随机概率），用于把「哪个更疼」量化后选方案。
 */
export function evaluateKeyScheme(scheme, params = {}) {
  const {
    people = 1,
    peakRatio = 1,
    normalRate = 1,
    attackRate = 10,
    farmAccounts = 1,
    accountPolicy = DEFAULT_ACCOUNT_POLICY,
    addressPolicy = DEFAULT_ADDRESS_POLICY,
  } = params;
  if (!Number.isFinite(people) || people <= 0) throw new RangeError('people must be positive');
  if (!Number.isFinite(peakRatio) || peakRatio <= 0 || peakRatio > 1) {
    throw new RangeError('peakRatio must be in (0, 1]');
  }
  for (const [name, v] of [['normalRate', normalRate], ['attackRate', attackRate], ['farmAccounts', farmAccounts]]) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  }
  if (!Number.isInteger(farmAccounts) || farmAccounts < 1) throw new RangeError('farmAccounts must be a positive integer');

  const concurrent = people * peakRatio;
  const normalDemand = concurrent * normalRate;
  const qAccount = policyRatePerSec(accountPolicy);
  const qAddress = policyRatePerSec(addressPolicy);

  if (scheme === 'address-only') {
    // 粗键桶容量就是地址层速率；正常聚合需求超出桶容量的部分被拒。
    const falseRejectRatio = ratio(normalDemand - qAddress, normalDemand);
    // 单一攻击者（一个来源地址）能穿过的速率上限 = 整个地址桶。
    const attackCapacity = qAddress;
    const bypassRatio = ratio(attackCapacity, attackRate);
    return {
      scheme,
      falseRejectRatio,
      bypassRatio,
      normalDemandPerSec: normalDemand,
      attackCapacityPerSec: attackCapacity,
      detail: { concurrentUsers: concurrent, qAddressPerSec: qAddress, qAccountPerSec: qAccount },
    };
  }

  if (scheme === 'account-only') {
    // 每个正常用户一个账号桶：代表性用户超配额的部分才误伤，不牵连他人。
    const falseRejectRatio = ratio(normalRate - qAccount, normalRate);
    // 账号农场：A 个账号各自最多 Qc，聚合能力线性放大。
    const attackCapacity = farmAccounts * qAccount;
    const bypassRatio = ratio(attackCapacity, attackRate);
    return {
      scheme,
      falseRejectRatio,
      bypassRatio,
      normalDemandPerSec: normalDemand,
      attackCapacityPerSec: attackCapacity,
      detail: { concurrentUsers: concurrent, qAddressPerSec: qAddress, qAccountPerSec: qAccount, farmAccounts },
    };
  }

  if (scheme === 'two-layer') {
    const frAccount = ratio(normalRate - qAccount, normalRate);
    const frAddress = ratio(normalDemand - qAddress, normalDemand);
    // 两层是 AND 闸门：任一超限即拒，误伤比例取并集 1-(1-a)(1-b)。
    const falseRejectRatio = clamp01(1 - (1 - frAccount) * (1 - frAddress));
    // 农场流量同时受账号聚合与地址总闸约束，取较小的容量上限。
    const attackCapacity = Math.min(farmAccounts * qAccount, qAddress);
    const bypassRatio = ratio(attackCapacity, attackRate);
    return {
      scheme,
      falseRejectRatio,
      bypassRatio,
      normalDemandPerSec: normalDemand,
      attackCapacityPerSec: attackCapacity,
      detail: {
        concurrentUsers: concurrent,
        qAddressPerSec: qAddress,
        qAccountPerSec: qAccount,
        farmAccounts,
        falseRejectAccount: frAccount,
        falseRejectAddress: frAddress,
      },
    };
  }

  throw new RangeError(`unknown scheme: ${scheme}（可选 address-only / account-only / two-layer）`);
}

/** 一次算出三套方案的代价行，便于报告与决策。 */
export function compareKeySchemes(params = {}) {
  const schemes = ['address-only', 'account-only', 'two-layer'];
  const rows = schemes.map((scheme) => evaluateKeyScheme(scheme, params));
  return { params, rows, byScheme: Object.fromEntries(rows.map((r) => [r.scheme, r])) };
}

/**
 * 按「哪个更疼」在方案间加权挑一条。
 * cost = falseInjuryWeight·误伤率 + bypassWeight·被绕比例，取最小者。
 * 权重由业务定：正常用户报障更疼就调高 falseInjuryWeight；
 * 攻击/资损更疼就调高 bypassWeight。权重无需归一化，内部按和归一。
 *
 * @param {Array|object} rows compareKeySchemes().rows（或其 byScheme）
 * @param {{falseInjuryWeight?:number, bypassWeight?:number, schemes?:string[]}} opts
 */
export function chooseKeyScheme(rows, { falseInjuryWeight = 0.5, bypassWeight = 0.5, schemes } = {}) {
  if (typeof falseInjuryWeight !== 'number' || !Number.isFinite(falseInjuryWeight) || falseInjuryWeight < 0) {
    throw new RangeError('falseInjuryWeight must be a finite non-negative number');
  }
  if (typeof bypassWeight !== 'number' || !Number.isFinite(bypassWeight) || bypassWeight < 0) {
    throw new RangeError('bypassWeight must be a finite non-negative number');
  }
  const wSum = falseInjuryWeight + bypassWeight;
  if (wSum <= 0) throw new RangeError('at least one weight must be positive');

  const list = Array.isArray(rows) ? rows : Object.values(rows?.byScheme ?? rows ?? {});
  const wanted = new Set(schemes ?? list.map((r) => r.scheme));
  const scored = list
    .filter((r) => r && wanted.has(r.scheme))
    .map((r) => {
      const score = (falseInjuryWeight * r.falseRejectRatio + bypassWeight * r.bypassRatio) / wSum;
      return { scheme: r.scheme, score, falseRejectRatio: r.falseRejectRatio, bypassRatio: r.bypassRatio };
    })
    .sort((a, b) => (a.score - b.score) || (a.scheme < b.scheme ? -1 : a.scheme > b.scheme ? 1 : 0));
  if (!scored.length) throw new RangeError('no scheme rows to choose from');
  return {
    recommended: scored[0].scheme,
    scores: scored,
    weights: { falseInjury: falseInjuryWeight / wSum, bypass: bypassWeight / wSum },
  };
}

/**
 * 面向用户的提示文案。工单里的提示框只有一句话（「请求过于频繁」），
 * 客户端原样弹出来、不看背后原因；后端至少要按失败层给出稳定、可展示的文案，
 * 并在结构化响应里带上 layer/retryAfter，供新版客户端区分「账号操作过快」
 * 与「当前网络出口共享过载」。
 */
export function rateLimitUserMessage(result = {}) {
  const retrySeconds = result.retryAfterSeconds
    ?? (typeof result.retryAfterMs === 'number' && result.retryAfterMs > 0
      ? Math.max(1, Math.ceil(result.retryAfterMs / 1000))
      : undefined);
  const wait = retrySeconds ? `，请 ${retrySeconds} 秒后再试` : '，请稍后再试';
  if (result.layer === LAYER_ACCOUNT) return `操作过于频繁${wait}`;
  if (result.layer === LAYER_ADDRESS) return `当前网络请求过于频繁${wait}`;
  return `请求过于频繁${wait}`;
}

/**
 * 适配仓库 middleware.createChain 的中间件：
 * 放行则把结论挂到 ctx.rateLimit 并调用 next；
 * 拒绝则写 429 + Retry-After + X-RateLimit-* 与结构化 body，且不调用 next
 * （请求不会到达业务/数据库）。登录态可由上游认证中间件挂在 ctx.account/ctx.user
 * 或 ctx.req.accountId 上，本中间件会一并识别。
 */
export function identityRateLimitMiddleware(limiter, { onReject } = {}) {
  return async function identityRateLimit(ctx, next) {
    const req = ctx?.req ?? ctx;
    const accountId = ctx?.accountId
      ?? ctx?.account?.id
      ?? ctx?.account?.uid
      ?? ctx?.user?.id
      ?? ctx?.user?.uid
      ?? req?.accountId
      ?? req?.userId;
    const input = { ...(req && typeof req === 'object' ? req : {}), accountId };
    const result = limiter.check(input);
    if (ctx && typeof ctx === 'object') ctx.rateLimit = result;

    if (result.allowed) {
      if (typeof next === 'function') await next();
      return;
    }

    if (!ctx?.res) {
      // 无 ctx/res 的直接调用风格：把结果交给 onReject 或原样返回，不假装写了响应。
      return onReject ? onReject(result) : result;
    }
    const retryAfterSec = result.retryAfterSeconds;
    ctx.res.status = 429;
    ctx.res.headers = {
      ...(ctx.res.headers ?? {}),
      'Retry-After': String(retryAfterSec),
      'X-RateLimit-Limit': String(result.limit),
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Scope': result.scope,
      'X-RateLimit-Layer': result.layer ?? '',
      'X-RateLimit-Key': result.key,
    };
    ctx.res.body = onReject
      ? onReject(result)
      : {
          error: 'RATE_LIMITED',
          code: 'IDENTITY_RATE_LIMIT',
          layer: result.layer,
          scope: result.scope,
          key: result.key,
          accountId: result.accountId,
          address: result.address,
          retryAfterMs: result.retryAfterMs,
          retryAfterSeconds: retryAfterSec,
          message: result.message,
        };
    ctx.res.sent = true;
  };
}
