
// 链路追踪：span 嵌套、耗时统计、采样、慢调用定位
export function createTracer({ sampleRate = 1, now = () => Date.now(), rand = Math.random } = {}) {
  const spans = [];
  const stack = [];
  return {
    start(name, attrs = {}) {
      const sampled = rand() < sampleRate;
      const span = { name, attrs, start: now(), end: null, children: [], sampled, parent: stack.at(-1) ?? null };
      if (span.parent) span.parent.children.push(span);
      stack.push(span);
      if (!span.parent) spans.push(span);
      return span;
    },
    end(span) {
      if (!span) return null;
      span.end = now();
      span.dur = span.end - span.start;
      const i = stack.lastIndexOf(span);
      if (i >= 0) stack.length = i;
      return span.dur;
    },
    // 子树总耗时包含子 span，自身耗时是总和减去孩子
    selfTime(span) {
      if (!span || span.dur == null) return -1;
      const kids = span.children.reduce((a, c) => a + (c.dur ?? 0), 0);
      return span.dur - kids;
    },
    // 超阈值的 span，按耗时降序
    slow(threshold) {
      const out = [];
      const walk = (s) => {
        if (s.dur != null && s.dur >= threshold) out.push(s);
        for (const c of s.children) walk(c);
      };
      for (const s of spans) walk(s);
      return out.sort((a, b) => b.dur - a.dur);
    },
    roots() { return [...spans]; },
    depth(span) {
      let d = 0, p = span?.parent;
      while (p) { d++; p = p.parent; }
      return d;
    },
  };
}

// ===== 请求轨迹保留策略 =====
//
// 线上事故复盘对应的三层规则（见 tracing/RETENTION-DESIGN.md）：
// 1. 每个请求掷一次骰子决定基础采样，采样率 1%。骰子不能用 Math.random：
//    同一份流量重放必须得到同一条保留集合，所以骰子是请求 id 的稳定哈希
//    （与 OpenTelemetry TraceIdRatio 采样同一思路：同一 id 永远落在同一侧）。
// 2. 慢请求无条件进入慢通道：durationMs >= slowThresholdMs。
//    最终保留条件就是「耗时超阈值 或者 掷中」。
// 3. 下游变慢时几乎所有请求都会超阈值，慢通道本身会把存储打满，所以每个接口的
//    慢请求保留数设上限 slowCapPerEndpoint；超了按耗时降序留最慢的，耗时相同按
//    请求 id 升序（全序，不依赖到达顺序，乱序重放选出的集合也一致）。
// 4. 存储里原来整份请求体都落盘，其中混着口令、手机号等隐私字段；入库前按
//    DEBUG_BODY_FIELD_WHITELIST 做白名单投影，表外字段整键丢弃。

export const DEFAULT_SAMPLE_RATE = 0.01;
export const DEFAULT_SLOW_THRESHOLD_MS = 1000;
export const DEFAULT_SLOW_CAP_PER_ENDPOINT = 200;

// 排查一次慢请求/报错时真正会翻的请求体字段：业务单据号、资源标识、查询与分页
// 参数、结构化数值、客户端与环境。口令、令牌、手机号、邮箱、证件号、银行卡号、
// 短信验证码、真实姓名、详细地址、自由文本备注等隐私/凭证字段不在表里，投影时
// 一律不进存储记录。身份关联走 requestId/traceId 与鉴权/审计日志，不靠请求体。
export const DEBUG_BODY_FIELD_WHITELIST = Object.freeze([
  'requestId',
  'traceId',
  'orderId',
  'cartId',
  'productId',
  'skuId',
  'couponId',
  'addressId',
  'keyword',
  'query',
  'page',
  'pageSize',
  'quantity',
  'amount',
  'currency',
  'channel',
  'client',
  'appVersion',
  'region',
]);

// FNV-1a 32 位哈希：确定性、零依赖、分布足够均匀，用于把请求 id 映射成骰子点。
export function fnv1a32(input) {
  let h = 0x811c9dc5;
  const s = String(input);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// 稳定骰子：返回 [0, 1)。同一 id（同一 seed）每次结果相同，重放可复现。
export function stableRoll(id, seed = 0) {
  return fnv1a32(`${seed}:${id}`) / 4294967296; // 2^32
}

// 稳定采样判定：骰子点 < sampleRate 即掷中。
export function stableSample(id, sampleRate = DEFAULT_SAMPLE_RATE, seed = 0) {
  return stableRoll(id, seed) < sampleRate;
}

// 按白名单裁剪对象。白名单项可以是顶层键，也可以是 'a.b' 形式的嵌套路径；
// 白名单之外的键（含全部隐私字段）不会出现在结果里。
export function pickWhitelistedFields(input, whitelist = DEBUG_BODY_FIELD_WHITELIST) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const path of whitelist) {
    const parts = String(path).split('.');
    let src = input;
    let dst = out;
    let reachable = true;
    for (let i = 0; i < parts.length; i++) {
      const key = parts[i];
      if (src == null || typeof src !== 'object' || !Object.prototype.hasOwnProperty.call(src, key)) {
        reachable = false;
        break;
      }
      if (i === parts.length - 1) {
        dst[key] = src[key];
      } else {
        if (typeof dst[key] !== 'object' || dst[key] === null) dst[key] = {};
        dst = dst[key];
        src = src[key];
      }
    }
    if (!reachable) continue;
  }
  return out;
}

// 把一条原始请求裁成可落盘的轨迹记录：轨迹元数据（定位/排序/统计要用）保留，
// 请求体只留白名单字段。span 树属于链路数据、不含请求体隐私，随整条轨迹保留。
export function projectRequestForStorage(req, whitelist = DEBUG_BODY_FIELD_WHITELIST) {
  const body = req?.body ?? req?.requestBody ?? {};
  const rawDur = req?.durationMs ?? req?.dur ?? null;
  const dur = rawDur == null || rawDur === '' ? null : Number(rawDur);
  const record = {
    requestId: req?.requestId ?? req?.id ?? null,
    endpoint: req?.endpoint ?? req?.path ?? null,
    method: req?.method ?? null,
    timestamp: req?.timestamp ?? null,
    durationMs: Number.isFinite(dur) ? dur : null,
    statusCode: req?.statusCode ?? req?.status ?? null,
    errorCode: req?.errorCode ?? null,
    body: pickWhitelistedFields(body, whitelist),
  };
  if (req?.spanCount != null) record.spanCount = req.spanCount;
  return record;
}

function endpointOf(req) {
  return String(req?.endpoint ?? req?.path ?? '_unknown_endpoint');
}

function idOf(req, index) {
  return String(req?.id ?? req?.requestId ?? `request-${index}`);
}

// 批量选择保留哪些请求。纯函数：不修改入参，同样的流量与配置两次调用得到完全
// 相同的 keptIds 与计数（重放验收）。返回 kept 是已做字段裁剪的存储记录，
// decisions 是逐条判定（测试/报告用来核对慢通道与骰子通道），stats 是汇总。
export function selectRetainedRequests(requests, options = {}) {
  if (!Array.isArray(requests)) throw new TypeError('selectRetainedRequests: requests 必须是数组');
  const cfg = {
    sampleRate: DEFAULT_SAMPLE_RATE,
    slowThresholdMs: DEFAULT_SLOW_THRESHOLD_MS,
    slowCapPerEndpoint: DEFAULT_SLOW_CAP_PER_ENDPOINT,
    whitelist: DEBUG_BODY_FIELD_WHITELIST,
    roll: (id) => stableRoll(id),
    ...options,
  };
  const rate = Number(cfg.sampleRate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new RangeError('sampleRate 必须是 [0, 1] 内的数');
  }
  const threshold = Number(cfg.slowThresholdMs);
  if (!Number.isFinite(threshold)) throw new RangeError('slowThresholdMs 必须是有限数');
  const rawCap = Number(cfg.slowCapPerEndpoint);
  if (!Number.isFinite(rawCap) && rawCap !== Number.POSITIVE_INFINITY) {
    throw new RangeError('slowCapPerEndpoint 必须是非负整数（或 Infinity 表示不限）');
  }
  const cap = rawCap === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(rawCap));
  // 骰子只允许依赖请求 id：重放/乱序时同一请求的骰子点必须不变。
  const roll = typeof cfg.roll === 'function' ? cfg.roll : (id) => stableRoll(id);

  const decisions = new Array(requests.length);
  const slowIndicesByEndpoint = new Map();
  const byEndpoint = {};
  let diceHits = 0;
  let slowCandidates = 0;

  for (let i = 0; i < requests.length; i++) {
    const req = requests[i] ?? {};
    const id = idOf(req, i);
    const endpoint = endpointOf(req);
    const durationMs = Number(req.durationMs ?? req.dur ?? 0);
    const diceHit = roll(id) < rate;
    // 与 createTracer().slow() 的口径一致：达到阈值即算慢（>=）。
    const isSlow = durationMs >= threshold;
    const d = {
      index: i,
      id,
      endpoint,
      durationMs,
      diceHit,
      isSlow,
      slowRank: null,
      slowKept: false,
      retained: false,
      reasons: [],
    };
    decisions[i] = d;
    if (diceHit) diceHits++;
    if (isSlow) {
      slowCandidates++;
      let list = slowIndicesByEndpoint.get(endpoint);
      if (!list) { list = []; slowIndicesByEndpoint.set(endpoint, list); }
      list.push(i);
    }
    if (!byEndpoint[endpoint]) {
      byEndpoint[endpoint] = { total: 0, diceHits: 0, slowCandidates: 0, slowKept: 0, cappedDropped: 0 };
    }
    const st = byEndpoint[endpoint];
    st.total++;
    if (diceHit) st.diceHits++;
    if (isSlow) st.slowCandidates++;
  }

  // 每个接口的慢候选按全序排序后只留前 cap 个：耗时降序，平局 id 升序，
  // 再平局用数组下标兜底（id 唯一时不会走到）。
  let slowKept = 0;
  let cappedDropped = 0;
  for (const [endpoint, indices] of slowIndicesByEndpoint) {
    indices.sort((a, b) => {
      const da = decisions[a].durationMs;
      const db = decisions[b].durationMs;
      if (db !== da) return db - da;
      const ia = decisions[a].id;
      const ib = decisions[b].id;
      if (ia !== ib) return ia < ib ? -1 : 1;
      return a - b;
    });
    const keepN = Math.min(cap, indices.length);
    const st = byEndpoint[endpoint];
    for (let k = 0; k < indices.length; k++) {
      const d = decisions[indices[k]];
      d.slowRank = k + 1;
      if (k < keepN) {
        d.slowKept = true;
        slowKept++;
        st.slowKept++;
      } else {
        cappedDropped++;
        st.cappedDropped++;
      }
    }
  }

  const kept = [];
  const keptIds = [];
  for (const d of decisions) {
    if (d.slowKept) d.reasons.push('slow-topk');
    if (d.diceHit) d.reasons.push('sample');
    d.retained = d.slowKept || d.diceHit;
    if (d.retained) {
      kept.push(projectRequestForStorage(requests[d.index], cfg.whitelist));
      keptIds.push(d.id);
    }
  }

  return {
    kept,
    keptIds,
    decisions,
    stats: {
      total: requests.length,
      sampleRate: rate,
      slowThresholdMs: threshold,
      slowCapPerEndpoint: cap,
      diceHits,
      slowCandidates,
      slowKept,
      cappedDropped,
      retained: kept.length,
      byEndpoint,
    },
  };
}
