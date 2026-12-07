
// 预加载：资源提示、优先级、去重、取消
//
// 386 元境外流量账单事故对应的收口（详见 artifacts/preload-billing-incident.md）：
// 1. 三端判断计费网络的接口不同、能力相同，必须收拢到业务层的同一个函数
//    resolveNetworkBilling()：安卓有明确标志（explicit），iOS 只给网络类型要自己推
//    （inferred），浏览器没有这个信息（unknown）。
// 2. 只有确定不计费才发起预取：preloadNetworkGate()/decidePreload() 对 unknown 一律
//    fail-closed；事故里安卓那条“能跑通”是因为旧门禁压根没做限制（legacyAndroidPreloadGate）。
// 3. 清单宽度由算式定：widthScore = firstHopProbability * pageBytes，超过阈值才留；
//    概率从埋点算，样本不足（samples < minSamples）的页面一律不进清单。
// 4. 清单生成结果落配置表（buildManifestConfig + PRELOAD_MANIFEST_TABLE_DDL），
//    字段结构与线上 preload_manifest_config 表一致。
// 5. 预取收益是差值：省下的首跳等待价值 - 多花的流量成本；计费网络下该差值必然为负，
//    所以计费网络根本不该发起预取，宽度算式只在放行（确定不计费）后决定清单宽窄。

// ---------------- 基础：资源提示 / 去重 / 优先级 / 取消（原有自检 API，保持兼容） ----------------

export function hints(resources, { base = "" } = {}) {
  return resources.map((r) => {
    const href = /^https?:\/\//i.test(r.href) ? r.href : base + r.href;
    return { href, as: r.as ?? null, priority: r.priority ?? "auto" };
  });
}

// 去重：同一个地址只提示一次，重复的提示对浏览器没有额外收益
export function dedupe(list) {
  const seen = new Set();
  return list.filter((h) => {
    const k = `${h.as ?? ""}:${h.href}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// 优先级：首屏必需的用高，下一页的用低，高优先级的数量要限制
export function schedule(list, { highMax = 3 } = {}) {
  const high = list.filter((h) => h.priority === "high").slice(0, highMax);
  const rest = list.filter((h) => !high.includes(h));
  return { high, low: rest, downgraded: list.filter((h) => h.priority === "high").length - high.length };
}

// 取消：用户离开页面或者网络变成按流量计费时，预加载要停
// 这是底层上下文谓词（显式给了 metered/hidden 信号才判停）；
// 三端计费状态的统一判定与 fail-closed 策略见 resolveNetworkBilling/decidePreload。
export function shouldStop(ctx) {
  if (ctx.metered) return { stop: true, reason: "metered" };
  if (ctx.hidden) return { stop: true, reason: "hidden" };
  return { stop: false };
}

// ---------------- 1. 三端计费网络判断：收拢到业务层的同一个函数 ----------------

export const PLATFORM = Object.freeze({
  ANDROID: "android",
  IOS: "ios",
  WEB: "web",
  UNKNOWN: "unknown",
});

// 归一化后的计费状态：不计费 / 计费 / 无法判定
export const BILLING = Object.freeze({
  UNMETERED: "unmetered",
  METERED: "metered",
  UNKNOWN: "unknown",
});

// 判定依据：平台明确给了标志（安卓）/ 按网络类型推断（iOS）/ 平台无此信息（浏览器）
export const BASIS = Object.freeze({
  EXPLICIT: "explicit",
  INFERRED: "inferred",
  NONE: "none",
});

function classification(platform, status, basis, evidence, extra = {}) {
  return {
    platform,
    status,
    basis,
    online: extra.online ?? true,
    inferred: basis === BASIS.INFERRED,
    evidence,
    ...extra,
  };
}

function asFiniteNumber(v, fallback = 0) {
  const n = typeof v === "string" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

// 安卓：系统有明确的“是否计费”标志，两种官方取法都收进来。
//   - ConnectivityManager.isActiveNetworkMetered()  -> { metered: true|false }
//   - NetworkCapabilities.hasCapability(NET_CAPABILITY_NOT_METERED)
//     -> { notMetered: true|false } 或 { capabilities: ["NET_CAPABILITY_NOT_METERED", ...] }
export function classifyAndroidNetwork(input = {}) {
  const explicitMetered = input.metered ?? input.isActiveNetworkMetered ?? input.activeNetworkMetered;
  if (explicitMetered === true) {
    return classification(PLATFORM.ANDROID, BILLING.METERED, BASIS.EXPLICIT, "isActiveNetworkMetered()=true，安卓明确标志：按流量计费");
  }
  if (explicitMetered === false) {
    return classification(PLATFORM.ANDROID, BILLING.UNMETERED, BASIS.EXPLICIT, "isActiveNetworkMetered()=false，安卓明确标志：不计费");
  }

  let notMetered = input.notMetered ?? input.hasNotMeteredCapability;
  if (notMetered == null && Array.isArray(input.capabilities)) {
    notMetered = input.capabilities.some(
      (c) => c === "NET_CAPABILITY_NOT_METERED" || c === "notMetered" || c === 1 || c === "NET_CAPABILITY_NOT_METERED（",
    );
    if (input.capabilities.length > 0 && !notMetered) {
      return classification(
        PLATFORM.ANDROID,
        BILLING.METERED,
        BASIS.EXPLICIT,
        "NetworkCapabilities 不含 NET_CAPABILITY_NOT_METERED，按计费网络处理",
      );
    }
  }
  if (notMetered === true) {
    return classification(PLATFORM.ANDROID, BILLING.UNMETERED, BASIS.EXPLICIT, "命中 NET_CAPABILITY_NOT_METERED，安卓明确标志：不计费");
  }
  if (notMetered === false) {
    return classification(PLATFORM.ANDROID, BILLING.METERED, BASIS.EXPLICIT, "未命中 NET_CAPABILITY_NOT_METERED，安卓明确标志：计费");
  }
  return classification(PLATFORM.ANDROID, BILLING.UNKNOWN, BASIS.NONE, "安卓未提供可用的计费标志（网络未就绪或字段缺失），按无法判定处理");
}

const IOS_WIFI_TYPES = new Set(["wifi", "wi-fi", "wlan", "wireless"]);
const IOS_CELLULAR_TYPES = new Set(["cellular", "cell", "lte", "4g", "5g", "wwan", "mobile"]);
const IOS_OFFLINE_TYPES = new Set(["none", "offline", "no-connection", "disconnected"]);

// iOS：系统只告诉业务网络类型（NWPath / Reachability 的 wifi / cellular），
// 没有“是否计费”的直接标志，计费与否由业务按类型推断并固化在这里：
//   Wi-Fi            -> 推断不计费（宽带/局域网，流量不按字节向用户计费）
//   cellular(含4G/5G) -> 推断计费（蜂窝套餐按流量/配额计费，境外漫游尤其昂贵）
//   none/other/缺省   -> 无法判定（离线单独标记 online=false）
// 这层推断是事故后 iOS 流量统计能与账单对上的原因：同一规则同时驱动门禁与统计。
export function classifyIosNetwork(input = {}) {
  const rawType = input.type ?? input.kind ?? input.connectionType ?? input.networkType ?? input.path?.type;
  const type = String(rawType ?? "").trim().toLowerCase();

  if (IOS_OFFLINE_TYPES.has(type) || input.online === false) {
    return classification(PLATFORM.IOS, BILLING.UNKNOWN, BASIS.NONE, "iOS 网络类型为 none/离线", { online: false });
  }
  if (IOS_WIFI_TYPES.has(type)) {
    return classification(PLATFORM.IOS, BILLING.UNMETERED, BASIS.INFERRED, "iOS 仅提供网络类型：type=wifi，业务推断为不计费");
  }
  if (IOS_CELLULAR_TYPES.has(type)) {
    return classification(PLATFORM.IOS, BILLING.METERED, BASIS.INFERRED, "iOS 仅提供网络类型：type=cellular，业务推断为计费（蜂窝流量）");
  }
  return classification(PLATFORM.IOS, BILLING.UNKNOWN, BASIS.NONE, `iOS 网络类型 "${rawType ?? "undefined"}" 无法推断计费状态，按无法判定处理`);
}

// 浏览器：Network Information API 只暴露 effectiveType / downlink / saveData，
// 压根没有“是否计费”这个信息。saveData 是用户的省流偏好，不能当作“不计费”的证据，
// 因此无论 connection 里有什么，归一化结果一律 unknown，门禁 fail-closed。
export function classifyWebNetwork(input = {}) {
  const conn = input.connection ?? input.netInfo ?? {};
  const online = input.online ?? (typeof navigator !== "undefined" ? navigator.onLine : true);
  if (online === false) {
    return classification(PLATFORM.WEB, BILLING.UNKNOWN, BASIS.NONE, "浏览器报告离线", { online: false });
  }
  return classification(
    PLATFORM.WEB,
    BILLING.UNKNOWN,
    BASIS.NONE,
    `浏览器无计费接口（effectiveType=${conn.effectiveType ?? "?"}, saveData=${conn.saveData ?? "?"}），计费状态不可知`,
    { connection: { effectiveType: conn.effectiveType ?? null, saveData: conn.saveData ?? null } },
  );
}

// 三端差异的唯一收口：业务层只认这一个函数的返回，不允许各端再各写判断。
// 入参形如 { platform:'android'|'ios'|'web', ...各端原始字段 }；
// 也接受已经归一化的分类对象（带 status）原样透传，以及旧版布尔 ctx { metered }。
export function resolveNetworkBilling(input = {}) {
  if (input && typeof input === "object" && input.status && Object.values(BILLING).includes(input.status) && input.platform) {
    return classification(input.platform, input.status, input.basis ?? BASIS.NONE, input.evidence ?? "已归一化分类透传", {
      online: input.online ?? true,
    });
  }
  const platform = String(input.platform ?? input.os ?? "").trim().toLowerCase();
  let c;
  if (platform === PLATFORM.ANDROID || platform === "android-os") c = classifyAndroidNetwork(input);
  else if (platform === PLATFORM.IOS || platform === "ios-os" || platform === "iphone" || platform === "ipad") c = classifyIosNetwork(input);
  else if (platform === PLATFORM.WEB || platform === "browser" || platform === "web-browser") c = classifyWebNetwork(input);
  else if (input.metered === true) {
    // 没有平台信息但给了旧版明确布尔标志（如 { metered: true/false }），按显式标志处理
    c = classification(PLATFORM.UNKNOWN, BILLING.METERED, BASIS.EXPLICIT, "旧版布尔上下文 metered=true");
  } else if (input.metered === false) {
    c = classification(PLATFORM.UNKNOWN, BILLING.UNMETERED, BASIS.EXPLICIT, "旧版布尔上下文 metered=false");
  } else {
    c = classification(PLATFORM.UNKNOWN, BILLING.UNKNOWN, BASIS.NONE, "缺少平台与计费标志，无法判定");
  }
  // 调用方显式声明离线时，任何平台的分类都标记为离线（门禁优先判 offline）
  if (input.online === false) c = { ...c, online: false };
  return c;
}

// 预取网络门禁：整个业务层唯一的“能不能发起预取”的网络决策。
// 策略是事故复盘定下的硬规则——只有确定不计费才发起预取：
//   - 安卓 explicit unmetered            -> 放行（confirmed_unmetered）
//   - iOS 推断 wifi=unmetered            -> 放行（inferred_unmetered，默认策略；
//                                            与事故后 iOS 流量统计对账口径一致）
//   - 安卓 explicit metered / iOS cellular -> 拦截（metered / metered_inferred）
//   - 浏览器 unknown / 任何 unknown         -> 拦截（unknown_billing，fail-closed）
//   - 离线                                -> 拦截（offline）
// options.allowInferredUnmetered=false 时，连 iOS 的类型推断也不承认，只认平台明确标志。
export function preloadNetworkGate(input, options = {}) {
  const { allowInferredUnmetered = true } = options;
  const c = resolveNetworkBilling(input ?? {});
  if (c.online === false) return { allow: false, reason: "offline", classification: c };
  if (c.status === BILLING.METERED) {
    return { allow: false, reason: c.basis === BASIS.INFERRED ? "metered_inferred" : "metered", classification: c };
  }
  if (c.status === BILLING.UNKNOWN) {
    return { allow: false, reason: "unknown_billing", classification: c };
  }
  if (c.basis === BASIS.INFERRED && !allowInferredUnmetered) {
    return { allow: false, reason: "inferred_unmetered_not_confirmed", classification: c };
  }
  return {
    allow: true,
    reason: c.basis === BASIS.EXPLICIT ? "confirmed_unmetered" : "inferred_unmetered",
    classification: c,
  };
}

// 业务总决策：页面隐藏（生命周期）与计费网络两道门，任一不满足都不发起预取。
// 注意与 shouldStop 的分工：shouldStop 是底层谓词、只认显式信号（保持旧自检语义）；
// decidePreload 是事故后的权威业务门禁，对“信息缺失”按不放行处理。
export function decidePreload(ctx = {}, options = {}) {
  if (ctx.hidden) return { allow: false, stop: true, reason: "hidden", classification: null };
  const gate = preloadNetworkGate(ctx.network ?? ctx, options);
  return { allow: gate.allow, stop: !gate.allow, reason: gate.reason, classification: gate.classification };
}

// 事故形态对照：线上安卓那条旧门禁。它“真正跑通”（预取链路确实执行、310MB 确实拉下来），
// 原因是计费限制根本没接进去——无论网络是否计费都返回放行。
// 仅用于复盘实验与回归对照；任何业务代码都不允许再调用它。
export function legacyAndroidPreloadGate() {
  return { allow: true, enforced: false, reason: "android_metered_check_not_wired" };
}

// 从 User-Agent 粗略识别三端（浏览器侧埋点/上报用；判定本身仍走 resolveNetworkBilling）
export function detectPlatformFromUserAgent(userAgent = "") {
  const ua = String(userAgent);
  if (/android/i.test(ua)) return PLATFORM.ANDROID;
  if (/iphone|ipad|ipod/i.test(ua)) return PLATFORM.IOS;
  if (/windows|macintosh|linux|cros/i.test(ua)) return PLATFORM.WEB;
  return PLATFORM.UNKNOWN;
}

// ---------------- 2. 清单宽度：首跳概率 × 页面字节数，阈值裁切 + 最小样本 ----------------

export const MB = 1_000_000; // 运营商账单按十进制 MB 计
export const DEFAULT_MIN_SAMPLES = 200; // 概率估计所需的最少埋点样本（首页曝光/首跳观测数）
// 宽度阈值（单位：字节 × 概率 = 期望字节）。widthScore 严格大于阈值才留。
// 取 150_000：在事故数据集上恰好留下首屏两个高首跳页面（0.62MB/p=.46、0.58MB/p=.40），
// 其余按页面关系全量列入的重页面得分都在阈值以下，小样本新页面先被样本规则剔除。
export const DEFAULT_WIDTH_THRESHOLD_BYTES = 150_000;
export const DEFAULT_HIGH_COUNT = 2; // 首屏只可能跳过去的一两个页面给 high 优先级

// 单个页面的首跳概率：p = hops / samples。
// 埋点聚合表每个候选页一行 { samples, hops }（samples 是该页概率估计依据的观测样本数）。
export function firstHopRate(stat = {}) {
  const samples = asFiniteNumber(stat.samples ?? stat.sampleCount ?? stat.n, 0);
  const hops = asFiniteNumber(stat.hops ?? stat.firstHops ?? stat.count ?? stat.hits, 0);
  if (samples <= 0) return { probability: null, samples, hops };
  return { probability: hops / samples, samples, hops };
}

// 原始首跳埋点会话流 -> 每个目标页的统计行。
// sessions 一条对应一次首页打开：{ firstHop: 'page-id' | null }，
// firstHop 是用户离开首页后的第一次跳转目标；null/空 表示没有首跳（停在首页/退出）。
// 同一次首页打开最多贡献一个首跳，所以各页 hops 之和 <= samples。
export function firstHopTable(sessions = []) {
  const samples = sessions.length;
  const counts = new Map();
  let noHop = 0;
  for (const s of sessions) {
    const to = typeof s === "string" ? s : s?.firstHop ?? s?.to ?? s?.target ?? null;
    if (to === null || to === undefined || to === "") {
      noHop += 1;
      continue;
    }
    const id = String(to);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const pages = [...counts.entries()]
    .map(([id, hops]) => ({ id, samples, hops, probability: samples ? hops / samples : null }))
    .sort((a, b) => b.hops - a.hops || a.id.localeCompare(b.id));
  return { samples, noHop, pages };
}

/**
 * 按宽度算式生成收窄后的预加载清单。
 *
 * 对每个候选页：
 *   1. 概率非法（非数/越界）-> 剔除 invalid_probability；
 *   2. 样本不足 samples < minSamples -> 一律剔除 insufficient_samples
 *      （小样本算出的高概率是噪声，例如新活动页 12 个样本里 2 次首跳，p=.167 不可信）；
 *   3. 宽度分 widthScore = probability * bytes；
 *      widthScore <= threshold -> 剔除 below_width_threshold（算式要求“超过阈值”，严格大于）；
 *   4. 留下的按 widthScore 降序排名，前 highCount 个给 high 优先级（对应首屏一两个跳转）。
 *
 * 输入页形如 { id, path?, bytes, samples, hops } 或 { id, bytes, probability, samples? }。
 * 纯函数，不修改输入。
 */
export function selectPreloadManifest(pages = [], options = {}) {
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
  const threshold = options.threshold ?? DEFAULT_WIDTH_THRESHOLD_BYTES;
  const highCount = options.highCount ?? DEFAULT_HIGH_COUNT;

  const included = [];
  const excluded = [];

  pages.forEach((raw, index) => {
    const page = { ...raw };
    const id = page.id ?? page.pageId ?? page.path ?? page.href ?? `page-${index}`;
    const bytes = Math.max(0, asFiniteNumber(page.bytes ?? page.size ?? page.byteSize, 0));

    const rate =
      page.probability != null
        ? { probability: asFiniteNumber(page.probability, NaN), samples: asFiniteNumber(page.samples ?? page.sampleCount, 0), hops: page.hops ?? null }
        : firstHopRate(page);
    const probability = rate.probability;

    if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
      excluded.push({ id, reason: "invalid_probability", bytes, probability: probability ?? null, samples: rate.samples });
      return;
    }
    if (!(rate.samples >= minSamples)) {
      excluded.push({
        id,
        reason: "insufficient_samples",
        bytes,
        probability,
        samples: rate.samples,
        minSamples,
        expectedBytes: bytes * probability,
      });
      return;
    }
    const expectedBytes = bytes * probability;
    if (!(expectedBytes > threshold)) {
      excluded.push({
        id,
        reason: "below_width_threshold",
        bytes,
        probability,
        samples: rate.samples,
        expectedBytes,
        threshold,
      });
      return;
    }
    included.push({ ...page, id, bytes, probability, samples: rate.samples, hops: rate.hops, expectedBytes, widthScore: expectedBytes });
  });

  included.sort((a, b) => b.expectedBytes - a.expectedBytes || String(a.id).localeCompare(String(b.id)));
  included.forEach((p, i) => {
    p.rank = i + 1;
    p.priority = i < highCount ? "high" : "low";
  });

  return {
    schema: "preload-manifest-selection/v1",
    minSamples,
    threshold,
    highCount,
    included,
    excluded,
    count: included.length,
    excludedCount: excluded.length,
    totalBytes: included.reduce((sum, p) => sum + p.bytes, 0),
    totalExpectedBytes: included.reduce((sum, p) => sum + p.expectedBytes, 0),
  };
}

// ---------------- 3. 清单落配置表：结构与线上 preload_manifest_config 一致 ----------------

export const PRELOAD_CONFIG_SCHEMA = "preload-manifest-config/v1";

// 配置表 DDL：清单生成结果写这张表（或等价的配置中心 KV），发布端/客户端按同一结构消费。
// 字段与 buildManifestConfig()/manifestConfigRows() 输出一一对应。
export const PRELOAD_MANIFEST_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS preload_manifest_config (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '自增主键',
  config_version  INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '配置版本',
  source_page     VARCHAR(64)  NOT NULL DEFAULT 'home' COMMENT '清单来源页面（首页）',
  page_id         VARCHAR(128) NOT NULL COMMENT '候选页面标识',
  page_path       VARCHAR(512) NOT NULL COMMENT '页面路径',
  page_bytes      BIGINT UNSIGNED NOT NULL COMMENT '页面资源字节数',
  first_hop_prob  DECIMAL(8,6) NOT NULL COMMENT '埋点算出的首跳概率',
  sample_count    INT UNSIGNED NOT NULL COMMENT '概率估计样本数',
  hop_count       INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '首跳命中次数',
  expected_bytes  BIGINT UNSIGNED NOT NULL COMMENT '宽度分=page_bytes*first_hop_prob',
  width_threshold BIGINT UNSIGNED NOT NULL COMMENT '宽度阈值，expected_bytes 严格大于才生效',
  min_samples     INT UNSIGNED NOT NULL COMMENT '最小样本门槛',
  rank_no         INT UNSIGNED NOT NULL COMMENT '按宽度分降序排名',
  priority        ENUM('high','low') NOT NULL DEFAULT 'low' COMMENT '前 highCount 个为 high',
  decision        ENUM('included','excluded') NOT NULL COMMENT '是否进清单',
  reject_reason   VARCHAR(64) NULL COMMENT '剔除原因：insufficient_samples/below_width_threshold/invalid_probability',
  generated_at    DATETIME(3) NOT NULL COMMENT '清单生成时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_config_page (config_version, page_id),
  KEY idx_decision_rank (decision, rank_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='首页预加载清单配置（概率×字节宽度裁切结果）';
`;

// 由选择结果构造配置表载荷（JSON 结构即线上配置那份结构；rows 与 DDL 列对应）
export function buildManifestConfig({ sourcePage = "home", home = null, selection, generatedAt = new Date().toISOString(), policy = {} } = {}) {
  const sel = selection ?? selectPreloadManifest([]);
  const configPolicy = {
    gate: "only_confirmed_unmetered",
    allowInferredUnmetered: policy.allowInferredUnmetered ?? true,
    minSamples: sel.minSamples,
    widthThresholdBytes: sel.threshold,
    highCount: sel.highCount,
    widthFormula: "firstHopProbability * pageBytes",
    inclusionRule: "expectedBytes > widthThresholdBytes",
    ...policy,
  };

  const pages = sel.included.map((p) => ({
    pageId: p.id,
    pagePath: p.path ?? p.href ?? `/${String(p.id).replace(/^\/?/, "")}`,
    pageBytes: p.bytes,
    firstHopProbability: Number(p.probability.toFixed(6)),
    sampleCount: p.samples,
    hopCount: p.hops ?? 0,
    expectedBytes: Math.round(p.expectedBytes),
    rankNo: p.rank,
    priority: p.priority,
    decision: "included",
  }));

  const decisions = [
    ...pages.map((p) => ({ pageId: p.pageId, decision: "included", rejectReason: null, rankNo: p.rankNo })),
    ...sel.excluded.map((e) => ({
      pageId: e.id,
      decision: "excluded",
      rejectReason: e.reason,
      expectedBytes: Math.round(e.expectedBytes ?? 0),
    })),
  ];

  return {
    schema: PRELOAD_CONFIG_SCHEMA,
    version: 1,
    sourcePage,
    generatedAt,
    policy: configPolicy,
    home: home
      ? { pageId: home.id ?? "home", pagePath: home.path ?? "/", pageBytes: home.bytes }
      : null,
    manifest: {
      pageCount: pages.length,
      totalBytes: sel.totalBytes,
      totalExpectedBytes: Math.round(sel.totalExpectedBytes),
      pages,
    },
    decisions,
  };
}

// 配置表行：字段名与 PRELOAD_MANIFEST_TABLE_DDL 的列一一对应，可直接落库
export function manifestConfigRows(config) {
  return config.manifest.pages.map((p) => ({
    config_version: config.version,
    source_page: config.sourcePage,
    page_id: p.pageId,
    page_path: p.pagePath,
    page_bytes: p.pageBytes,
    first_hop_prob: p.firstHopProbability,
    sample_count: p.sampleCount,
    hop_count: p.hopCount,
    expected_bytes: p.expectedBytes,
    width_threshold: config.policy.widthThresholdBytes,
    min_samples: config.policy.minSamples,
    rank_no: p.rankNo,
    priority: p.priority,
    decision: "included",
    reject_reason: null,
    generated_at: config.generatedAt,
  }));
}

function sqlEscape(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/'/g, "''");
}

// 生成配置发布 SQL：建表 DDL + 生效行 INSERT（被剔除页不写生效行，只进 decisions 留痕）
export function renderManifestConfigSql(config, { table = "preload_manifest_config" } = {}) {
  const rows = manifestConfigRows(config);
  const cols = [
    "config_version",
    "source_page",
    "page_id",
    "page_path",
    "page_bytes",
    "first_hop_prob",
    "sample_count",
    "hop_count",
    "expected_bytes",
    "width_threshold",
    "min_samples",
    "rank_no",
    "priority",
    "decision",
    "reject_reason",
    "generated_at",
  ];
  const values = rows
    .map((r) => {
      const vals = cols.map((c) => {
        const v = r[c];
        if (v === null || v === undefined) return "NULL";
        if (c === "generated_at") return `'${sqlEscape(String(v).replace("T", " ").replace("Z", "").slice(0, 23))}'`;
        if (typeof v === "string") return `'${sqlEscape(v)}'`;
        return String(v);
      });
      return `  (${vals.join(", ")})`;
    })
    .join(",\n");
  return [
    PRELOAD_MANIFEST_TABLE_DDL.trim(),
    "",
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES`,
    `${values};`,
    "",
  ].join("\n");
}

// ---------------- 4. 预取收益账：省下的首跳等待 - 多花的流量成本 ----------------

// 按链路吞吐估页面完整下载等待（毫秒）；预取命中时省下的就是这段时间
export function downloadWaitMs(bytes, throughputBps) {
  if (!Number.isFinite(throughputBps) || throughputBps <= 0) return null;
  return (Math.max(0, bytes) / throughputBps) * 1000;
}

/**
 * 单个页面的预取收益差值（统一折算成元）：
 *   收益 = 期望省下的首跳等待 × 用户时间单价
 *          （等待只在用户真的首跳到该页时兑现，所以乘 probability）
 *   成本 = 预取字节数 × 单位流量价格（计费网络下发起即产生，与是否被用到无关）
 *   net  = 收益 - 成本
 * 计费网络（境外漫游单价高、概率 < 1）下这个差值必然为负——
 * 这正是门禁“只有确定不计费才发起预取”的经济学根据，而不是靠调用方自觉。
 */
export function prefetchBenefit({
  bytes = 0,
  probability = 1,
  waitSavedMs = 0,
  timeValueCnyPerHour = 0,
  priceCnyPerByte = 0,
} = {}) {
  const p = Math.min(1, Math.max(0, asFiniteNumber(probability, 0)));
  const waitMs = Math.max(0, asFiniteNumber(waitSavedMs, 0));
  const expectedWaitSavedMs = waitMs * p;
  const waitValueCny = (expectedWaitSavedMs / 3_600_000) * Math.max(0, asFiniteNumber(timeValueCnyPerHour, 0));
  const trafficCostCny = Math.max(0, asFiniteNumber(bytes, 0)) * Math.max(0, asFiniteNumber(priceCnyPerByte, 0));
  const netCny = waitValueCny - trafficCostCny;
  return {
    bytes: asFiniteNumber(bytes, 0),
    probability: p,
    waitSavedMs: waitMs,
    expectedWaitSavedMs,
    timeValueCnyPerHour: asFiniteNumber(timeValueCnyPerHour, 0),
    priceCnyPerByte: asFiniteNumber(priceCnyPerByte, 0),
    waitValueCny,
    trafficCostCny,
    netCny,
    verdict: netCny > 0 ? "positive" : netCny < 0 ? "negative" : "zero",
  };
}

// 整张清单的收益账：逐页用同一链路速率估等待，再汇总。
// 页面概率可以直接给 probability/firstHopProbability，也可以给埋点统计行
// { samples, hops } 由 firstHopRate 计算；都没有时按 p=1（最大化等待收益，
// 对“计费网络下差值必为负”是最保守的证明方向）。
export function manifestBenefit(pages = [], { throughputBps, timeValueCnyPerHour = 0, priceCnyPerByte = 0 } = {}) {
  const items = pages.map((p) => {
    const bytes = p.bytes ?? p.pageBytes ?? 0;
    const probability =
      p.probability ?? p.firstHopProbability ?? firstHopRate(p).probability ?? 1;
    const waitSavedMs = downloadWaitMs(bytes, throughputBps) ?? 0;
    return { pageId: p.id ?? p.pageId ?? p.page_id ?? null, ...prefetchBenefit({ bytes, probability, waitSavedMs, timeValueCnyPerHour, priceCnyPerByte }) };
  });
  const sum = (k) => items.reduce((s, i) => s + i[k], 0);
  return {
    throughputBps,
    timeValueCnyPerHour,
    priceCnyPerByte,
    items,
    totalBytes: sum("bytes"),
    totalExpectedWaitSavedMs: sum("expectedWaitSavedMs"),
    totalWaitValueCny: sum("waitValueCny"),
    totalTrafficCostCny: sum("trafficCostCny"),
    netCny: sum("netCny"),
    verdict: sum("netCny") > 0 ? "positive" : sum("netCny") < 0 ? "negative" : "zero",
  };
}

// 让收益差值转正所需的用户时间单价（元/小时）。
// 事故口径下该值高达十万元/小时量级，任何真实用户时间估值都远低于它，
// 因而“计费网络下差值必然为负”是可计算、可回归的结论，而不是口号。
export function breakEvenTimeValueCnyPerHour({ trafficCostCny, expectedWaitSavedMs }) {
  const hours = asFiniteNumber(expectedWaitSavedMs, 0) / 3_600_000;
  if (hours <= 0) return Number.POSITIVE_INFINITY;
  return asFiniteNumber(trafficCostCny, 0) / hours;
}

// ---------------- 5. 事故窗口时间线与端到端编排 ----------------

/**
 * 把一次预取计划确定性地铺到事故的 8 秒窗口（打开应用后第 3~11 秒）。
 * 不做真实网络请求，只产出带时间戳的传输记录，用于复盘“时间戳集中在第 3 到 11 秒”。
 */
export function buildWindowTimeline({ homeBytes = 0, pages = [], startSec = 3, endSec = 11 } = {}) {
  const span = endSec - startSec;
  const records = [];
  if (homeBytes > 0) {
    records.push({ kind: "home", id: "home", atSec: startSec, bytes: homeBytes });
  }
  pages.forEach((p, i) => {
    const atSec = pages.length <= 1 ? startSec : startSec + Math.round((i * span) / Math.max(1, pages.length - 1));
    records.push({ kind: "preload", id: p.id ?? p.pageId, atSec, bytes: p.bytes ?? p.pageBytes ?? 0, priority: p.priority ?? null });
  });
  records.sort((a, b) => a.atSec - b.atSec || (a.kind === "home" ? -1 : 1) || String(a.id).localeCompare(String(b.id)));

  const bySecondMap = new Map();
  for (const r of records) bySecondMap.set(r.atSec, (bySecondMap.get(r.atSec) ?? 0) + r.bytes);
  const bySecond = [...bySecondMap.entries()].map(([sec, bytes]) => ({ sec, bytes })).sort((a, b) => a.sec - b.sec);

  return {
    startSec,
    endSec,
    windowSeconds: endSec - startSec,
    records,
    bySecond,
    totalBytes: records.reduce((s, r) => s + r.bytes, 0),
    homeBytes,
    preloadBytes: pages.reduce((s, p) => s + (p.bytes ?? p.pageBytes ?? 0), 0),
    largestRecordBytes: records.reduce((m, r) => Math.max(m, r.bytes), 0),
  };
}

/**
 * 端到端业务编排：三端上下文 -> 统一门禁 -> 概率宽度清单 -> 预取计划。
 * 门禁不放行时 selection 照常计算（用于配置/观测），但 fetches 为空、preloadBytes=0，
 * 即一个预取字节都不会发出。
 */
export function planPreload(ctx, candidates = [], options = {}) {
  const decision = decidePreload(ctx, options.gate ?? {});
  const selection = selectPreloadManifest(candidates, options.manifest ?? {});
  if (!decision.allow) {
    return {
      allowed: false,
      reason: decision.reason,
      decision,
      selection,
      fetches: [],
      preloadBytes: 0,
    };
  }
  const fetches = selection.included.map((p) => ({
    id: p.id,
    path: p.path ?? null,
    href: p.href ?? null,
    bytes: p.bytes,
    probability: p.probability,
    expectedBytes: p.expectedBytes,
    priority: p.priority,
    rank: p.rank,
  }));
  return {
    allowed: true,
    reason: decision.reason,
    decision,
    selection,
    fetches,
    preloadBytes: selection.totalBytes,
  };
}

// 执行预取计划：loader 可注入（测试用计数 loader，生产接真实资源加载器）。
// 计划被门禁拦截时直接返回，绝不调用 loader。
export async function executePreloadPlan(plan, loader) {
  if (!plan?.allowed) return { fired: false, fetched: [], bytes: 0 };
  const load = loader ?? (async (f) => ({ id: f.id, bytes: f.bytes }));
  const fetched = [];
  for (const f of plan.fetches) {
    fetched.push(await load(f));
  }
  return { fired: true, fetched, bytes: fetched.reduce((s, f) => s + (f.bytes ?? 0), 0) };
}
