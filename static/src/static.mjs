
// 静态资源发布：缓存头策略、内容指纹粒度、发布顺序与可见版本重放
//
// 三个结论对应题面三件事：
//   1. 缓存头策略 —— 有效期由「文件名是否含内容指纹」决定：
//      含指纹（地址随内容变）→ 长缓存 immutable；不含（入口页面，地址不变）→ 每次协商。
//   2. 指纹粒度   —— 每个文件一份内容哈希前缀（默认 8 个十六进制字符 / 32 bit），
//      并对照「查询串版本号」按改造成本与代理兼容性排序选型。
//   3. 发布顺序   —— 先传全部带指纹的新资源，最后才换入口页面；
//      同一次发版的重放必须给出同一个可见版本。

import { createHash } from 'node:crypto';

// ========== 结论一：缓存头策略 ==========

// 带内容指纹资源的长缓存时长：365 天。地址里带哈希，内容变地址就变，不会命中旧副本。
export const LONG_CACHE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60; // 31536000
// 入口页面 / 不带指纹的资源：新鲜期为 0，每次使用都要协商（ETag/Last-Modified 命中则 304）。
export const ENTRY_MAX_AGE_SECONDS = 0;
// 指纹前缀的默认长度（十六进制字符数）：webpack [contenthash:8] / 常见构建产物的默认粒度。
export const FINGERPRINT_HEX_LENGTH = 8;

// 数值结论的容差自检：题面要求三个结论误差不超过两成。
export function withinTolerance(actual, target, band = 0.2) {
  const a = Number(actual);
  const t = Number(target);
  if (!Number.isFinite(a) || !Number.isFinite(t)) return false;
  if (t === 0) return a === 0;
  return Math.abs(a - t) / Math.abs(t) <= band + 1e-12;
}

// 文件名里有没有内容指纹：形如 app.a1b2c3d4.js、app-a1b2c3d4.js、vendor_ab12cd34ef.css。
// 指纹段是 8 位以上十六进制，分隔符为 . - _，且后面只跟扩展名（允许 .js.map 这类多级后缀）。
export function hasContentFingerprint(filename, { minHexLength = FINGERPRINT_HEX_LENGTH } = {}) {
  const name = String(filename ?? '');
  if (!name) return false;
  const re = new RegExp(`[-._][0-9a-f]{${minHexLength},}(?:\\.[A-Za-z0-9]+)+$`, 'i');
  return re.test(name);
}

// 缓存策略的唯一式子：maxAge = 含指纹 ? 31536000 : 0。
// 指纹判定：构建清单显式给出 hashed/fingerprinted 布尔标记时以清单为准
// （这是「构建流程是否产出指纹」的直接依据）；没给标记时按文件名里的指纹段判定。
export function cachePolicy(input = {}) {
  const name = input.name ?? input.path ?? input.filename ?? '';
  const declared = typeof input.hashed === 'boolean'
    ? input.hashed
    : (typeof input.fingerprinted === 'boolean' ? input.fingerprinted : undefined);
  const fingerprinted = declared ?? hasContentFingerprint(name, {
    minHexLength: input.minHexLength ?? FINGERPRINT_HEX_LENGTH,
  });
  const maxAgeSeconds = fingerprinted
    ? (input.fingerprintMaxAgeSeconds ?? LONG_CACHE_MAX_AGE_SECONDS)
    : (input.entryMaxAgeSeconds ?? ENTRY_MAX_AGE_SECONDS);
  const directives = ['public', `max-age=${maxAgeSeconds}`];
  if (fingerprinted) directives.push('immutable');
  else directives.push('must-revalidate');
  return {
    fingerprinted,
    maxAgeSeconds,
    revalidateEveryUse: !fingerprinted,
    validatorRequired: !fingerprinted,
    cacheControl: directives.join(', '),
  };
}

// 基线接口：静态资源缓存头。asset.hashed 走长缓存；其余 max-age=0 + must-revalidate。
export function cacheHeaders(asset, { now = () => Date.now() } = {}) {
  const policy = cachePolicy({ ...asset, name: asset.name ?? asset.path ?? '' });
  const headers = { 'cache-control': policy.cacheControl };
  if (!policy.fingerprinted) {
    const age = Math.floor((now() - (asset.mtime ?? 0)) / 1000);
    headers.age = age;
  }
  return headers;
}

// 事故对照：入口被误设长缓存时，发版后用户看到旧页面的最坏滞后期就是整个 max-age
// （新鲜期内浏览器根本不发请求）；改成每次协商后该上界为 0。
export function worstCaseStaleLagSeconds(policy) {
  return policy.revalidateEveryUse ? 0 : policy.maxAgeSeconds;
}

// ========== 结论二：指纹粒度与版本化做法选型 ==========

// 确定性内容摘要：同一内容永远同一摘要，内容变摘要必变（sha256，无随机、无时钟）。
export function contentDigest(content, { algorithm = 'sha256' } = {}) {
  return createHash(algorithm).update(String(content ?? ''), 'utf8').digest('hex');
}

// 取摘要前缀作为文件名指纹；hexLength 个十六进制字符 = hexLength*4 个比特。
export function contentFingerprint(content, { hexLength = FINGERPRINT_HEX_LENGTH } = {}) {
  return contentDigest(content).slice(0, hexLength);
}

// 基线签名兼容：fingerprint(hashFn, content) 沿用「哈希函数 + 内容」的调用方式；
// 也支持 fingerprint(content) 直接用内置 sha256 前缀。
export function fingerprint(hash, content) {
  if (typeof hash === 'function') {
    const digest = String(hash(String(content ?? '')));
    return { fingerprinted: true, digest };
  }
  return { fingerprinted: true, digest: contentFingerprint(hash) };
}

// 把指纹插进扩展名之前：app.js + a1b2c3d4 -> app.a1b2c3d4.js（目录部分原样保留）。
export function withContentFingerprint(filename, hex) {
  const name = String(filename ?? '');
  const m = /^(.*?)(\.[A-Za-z0-9]+)$/.exec(name);
  if (!m) return `${name}.${hex}`;
  return `${m[1]}.${hex}${m[2]}`;
}

// 反解带指纹的文件名；不带指纹返回 { fingerprinted: false }。
export function parseFingerprintedName(filename, { minHexLength = FINGERPRINT_HEX_LENGTH } = {}) {
  const m = new RegExp(
    `^(.*?)[-._]([0-9a-f]{${minHexLength},})((?:\\.[A-Za-z0-9]+)+)$`, 'i',
  ).exec(String(filename ?? ''));
  if (!m) return { fingerprinted: false };
  return { fingerprinted: true, base: m[1], fingerprint: m[2].toLowerCase(), suffix: m[3] };
}

// 生日碰撞概率近似：N 个文件、b 比特指纹空间，P(至少一次碰撞) ≈ 1 - exp(-N(N-1)/(2*2^b))。
export function birthdayCollisionProbability(assetCount, hexBits) {
  const n = Number(assetCount);
  const bits = Number(hexBits);
  if (!(n > 1)) return 0;
  const space = 2 ** bits;
  const lambda = (n * (n - 1)) / (2 * space);
  return 1 - Math.exp(-lambda);
}

// 按目标碰撞上界反推所需的最短指纹位数（十六进制字符数向上取整）。
// 例：N=8、ε=1e-8 → L = ceil(log16(N(N-1)/(2ε))) = 8。
export function requiredHexLength({ assetCount, maxCollisionProbability = 1e-8 }) {
  const n = Number(assetCount);
  const eps = Number(maxCollisionProbability);
  if (!(n > 1)) return FINGERPRINT_HEX_LENGTH;
  const needed = (n * (n - 1)) / (2 * eps);
  return Math.max(1, Math.ceil(Math.log(needed) / Math.log(16)));
}

// 两种版本化做法的对照评分。effort 是改造成本（1 最省力，5 最费工）；
// proxyCompatibility 是缓存键/中间层兼容性（1 最差，5 最好）。
export const VERSION_STRATEGY_OPTIONS = [
  {
    id: 'filename-fingerprint',
    label: '全量文件名带内容指纹',
    buildChangeEffort: 4,
    proxyCompatibility: 5,
    cacheKeyReliance: 'path',
    queryCacheRisk: false,
    cacheKeyRequirementMet: true,
    note: '构建产出内容哈希并改写入口引用；缓存键就是路径，所有代理/CDN/浏览器都按路径区分，可安全长缓存与 immutable。',
  },
  {
    id: 'query-version',
    label: '查询串加版本号',
    buildChangeEffort: 2,
    proxyCompatibility: 3,
    cacheKeyReliance: 'query',
    queryCacheRisk: true,
    cacheKeyRequirementMet: false,
    note: '给 URL 拼 ?v= 即可，改造小；但部分代理规范化或忽略查询串、或不缓存带参 URL，版本号在这些中间层会失效。',
  },
];

const round4 = (x) => Math.round(x * 10000) / 10000;

// 两个维度各算一次归一化得分，按权重合成并排序。默认兼容性（缓存键正确性）权重更高：
// 本次事故正是缓存键/缓存策略错了，成本是一次性的，兼容性缺陷会持续让更新失效。
export function scoreVersionStrategies(options = VERSION_STRATEGY_OPTIONS, weights = { cost: 0.4, compatibility: 0.6 }) {
  const wCost = weights.cost ?? 0.4;
  const wCompat = weights.compatibility ?? 0.6;
  return options.map((o) => {
    const costGoodness = (5 - o.buildChangeEffort) / 4;       // 越省力越高
    const compatGoodness = (o.proxyCompatibility - 1) / 4;    // 越兼容越高
    const weightedScore = wCost * costGoodness + wCompat * compatGoodness;
    return {
      id: o.id,
      label: o.label,
      buildChangeEffort: o.buildChangeEffort,
      proxyCompatibility: o.proxyCompatibility,
      costGoodness: round4(costGoodness),
      compatGoodness: round4(compatGoodness),
      weightedScore: round4(weightedScore),
      cacheKeyRequirementMet: o.cacheKeyRequirementMet,
      note: o.note,
    };
  }).sort((a, b) => b.weightedScore - a.weightedScore || a.id.localeCompare(b.id));
}

export function chooseVersionStrategy(options = VERSION_STRATEGY_OPTIONS, weights) {
  const ranking = scoreVersionStrategies(options, weights);
  const chosen = ranking[0];
  return {
    chosen: chosen.id,
    ranking,
    weights: { cost: weights?.cost ?? 0.4, compatibility: weights?.compatibility ?? 0.6 },
    reason: chosen.id === 'filename-fingerprint'
      ? '加权得分最高，且唯一满足「缓存键按地址区分」的硬要求；查询串方案改造成本低，但在忽略查询串的代理上会让版本号失效。'
      : '按给定权重排序得分最高。',
  };
}

// ========== 结论三：发布顺序与可见版本重放 ==========

export function etagOf(content) {
  return `"${contentDigest(content).slice(0, 32)}"`;
}

// 入口 HTML：按引用生成 link/script，顺序由资源清单决定（确定性）。
export function renderEntryHtml(refs = [], { releaseId = 'release' } = {}) {
  const css = refs.filter((r) => r.kind === 'css')
    .map((r) => `  <link rel="stylesheet" href="${r.url}">`)
    .join('\n');
  const js = refs.filter((r) => r.kind === 'js')
    .map((r) => `  <script src="${r.url}" defer></script>`)
    .join('\n');
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    `  <meta name="build" content="${releaseId}">`,
    css,
    '</head>',
    '<body>',
    '  <div id="app"></div>',
    js,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

// 从 HTML 里抽出被引用的资源 URL 与类型（script=js 缺失会白屏；css 缺失只影响样式）。
export function extractReferences(html) {
  const out = [];
  const re = /<(?:script|link|img)\b[^>]*?(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(String(html ?? ''))) !== null) {
    const tagText = m[0];
    const url = m[1];
    let kind = 'asset';
    if (/^<script\b/i.test(tagText)) kind = 'js';
    else if (/stylesheet/i.test(tagText) || /\.css(?:[?#]|$)/i.test(url)) kind = 'css';
    else if (/\.(?:png|jpe?g|gif|svg|webp|avif|woff2?|ttf|ico)(?:[?#]|$)/i.test(url)) kind = 'image';
    out.push({ url, kind });
  }
  return out;
}

// 构建一个发布清单：资源内容 -> 指纹文件名；入口 HTML 引用这些指纹地址。
export function buildReleaseManifest({ releaseId, entryPath = 'index.html', assets = [] } = {}) {
  const builtAssets = assets.map((a) => {
    const content = String(a.content ?? '');
    const digest = contentDigest(content);
    const fingerprint = digest.slice(0, FINGERPRINT_HEX_LENGTH);
    const url = withContentFingerprint(a.logicalPath, fingerprint);
    return {
      logicalPath: a.logicalPath,
      url,
      kind: a.kind ?? (/\.css(?:[?#]|$)/i.test(a.logicalPath) ? 'css' : 'js'),
      content,
      digest,
      fingerprint,
      bytes: new TextEncoder().encode(content).length,
    };
  });
  const entryContent = renderEntryHtml(
    builtAssets.map((a) => ({ url: a.url, kind: a.kind })),
    { releaseId },
  );
  return {
    releaseId,
    entryPath,
    entryContent,
    entryDigest: contentDigest(entryContent),
    entryEtag: etagOf(entryContent),
    assets: builtAssets,
  };
}

// 内存发布存储：路径 -> 文件。指纹资源是内容寻址的，新旧版本路径不同，旧文件保留即可。
export function createDeployStore() {
  const files = new Map();
  return {
    put(path, { content = '', hashed = false, kind = 'asset' } = {}) {
      const file = { path, content: String(content), digest: contentDigest(content), etag: etagOf(content), hashed, kind };
      files.set(path, file);
      return file;
    },
    get(path) { return files.get(String(path)) ?? null; },
    has(path) { return files.has(String(path)); },
    paths() { return [...files.keys()].sort(); },
    delete(path) { return files.delete(String(path)); },
    get size() { return files.size; },
  };
}

// 整版发布（用于播种上一版本：旧入口 + 旧指纹资源全部在网）。
export function publishRelease(store, release) {
  for (const a of release.assets) {
    store.put(a.url, { content: a.content, hashed: true, kind: a.kind });
  }
  store.put(release.entryPath, { content: release.entryContent, hashed: false, kind: 'html' });
  return store;
}

// 发布计划：assets-first（正确）= 全部资源步骤在前、入口步骤在最后；
// entry-first（事故顺序）= 入口先传、资源后传。
export function buildReleasePlan(release, { order = 'assets-first' } = {}) {
  const assetSteps = release.assets.map((a) => ({
    kind: 'asset',
    path: a.url,
    content: a.content,
    hashed: true,
    assetKind: a.kind,
  }));
  const entryStep = {
    kind: 'entry',
    path: release.entryPath,
    content: release.entryContent,
    hashed: false,
    assetKind: 'html',
  };
  const ordered = order === 'entry-first' ? [entryStep, ...assetSteps] : [...assetSteps, entryStep];
  const steps = ordered.map((s, i) => ({ ...s, seq: i + 1 }));
  const entrySeq = steps.findIndex((s) => s.kind === 'entry') + 1;
  return {
    order,
    steps,
    totalSteps: steps.length,
    entrySeq,
    assetCount: assetSteps.length,
    entryIsLast: entrySeq === steps.length,
  };
}

export const WHITE_SCREEN_VERSION = 'WHITE_SCREEN';

// 观察某个存储状态下访客真正能看到的版本：入口在不在、引用的脚本齐不齐。
// 任一被引用的 JS 缺失 -> 白屏；CSS 缺失 -> 降级但不白屏。
export function observeVisibleVersion(store, entryPath = 'index.html') {
  const entry = store.get(entryPath);
  if (!entry) return { status: 'no-entry', version: null, entryDigest: null, missingJs: [], missingCss: [], loaded: [] };
  const refs = extractReferences(entry.content);
  const missingJs = [];
  const missingCss = [];
  const loaded = [];
  for (const ref of refs) {
    const file = store.get(ref.url);
    if (!file) {
      if (ref.kind === 'js') missingJs.push(ref.url);
      else if (ref.kind === 'css') missingCss.push(ref.url);
      continue;
    }
    loaded.push({ url: ref.url, digest: file.digest });
  }
  if (missingJs.length > 0) {
    return { status: 'white-screen', version: WHITE_SCREEN_VERSION, entryDigest: entry.digest, missingJs, missingCss, loaded };
  }
  const assetSig = loaded.map((l) => l.digest.slice(0, 8)).sort().join('+');
  const status = missingCss.length > 0 ? 'degraded' : 'rendered';
  return {
    status,
    version: `${status === 'degraded' ? 'degraded' : 'r'}${entry.digest.slice(0, 8)}-${assetSig || 'no-assets'}`,
    entryDigest: entry.digest,
    missingJs,
    missingCss,
    loaded,
  };
}

// 一次发版的确定性重放：播种上一版 -> 按计划逐步上传 -> 每个步点观察可见版本。
// 纯函数：无时钟、无随机、无 IO，同一 scenario 跑两次结果 JSON 完全一致。
export function replayDeployment(scenario) {
  const { previous = null, next, order = 'assets-first', entryPath = 'index.html' } = scenario;
  const store = createDeployStore();
  if (previous) publishRelease(store, previous);

  const before = observeVisibleVersion(store, entryPath);
  const plan = buildReleasePlan(next, { order });
  const observations = [{
    point: 'before-deploy', step: 0, appliedKind: null, appliedPath: null,
    status: before.status, version: before.version,
    missingJs: before.missingJs, missingCss: before.missingCss,
  }];

  for (const step of plan.steps) {
    store.put(step.path, { content: step.content, hashed: step.hashed, kind: step.assetKind });
    const obs = observeVisibleVersion(store, entryPath);
    observations.push({
      point: `after-step-${step.seq}`,
      step: step.seq,
      appliedKind: step.kind,
      appliedPath: step.path,
      status: obs.status,
      version: obs.version,
      missingJs: obs.missingJs,
      missingCss: obs.missingCss,
    });
  }

  const after = observeVisibleVersion(store, entryPath);
  return {
    order,
    releaseId: next.releaseId,
    plan: { totalSteps: plan.totalSteps, entrySeq: plan.entrySeq, assetCount: plan.assetCount, entryIsLast: plan.entryIsLast },
    observations,
    beforeVersion: before.version,
    finalVersion: after.version,
    finalStatus: after.status,
    whiteScreenPoints: observations
      .filter((o) => o.status === 'white-screen')
      .map((o) => ({ step: o.step, appliedKind: o.appliedKind, missingJs: o.missingJs })),
    versionSequence: observations.map((o) => o.version),
  };
}

// 同一发版重放两次：返回两次结果与逐字节级一致判定（JSON 快照）。
export function replayDeploymentTwice(scenario) {
  const run1 = replayDeployment(scenario);
  const run2 = replayDeployment(scenario);
  return {
    run1,
    run2,
    identical: JSON.stringify(run1) === JSON.stringify(run2),
    finalVisibleVersion: run1.finalVersion,
  };
}

// ========== 基线接口：路径安全与范围请求（原样保留） ==========

// 路径安全：不允许跳出根目录
export function resolve(root, urlPath) {
  const parts = [];
  for (const seg of String(urlPath).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return { ok: false, reason: 'escape' };
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (!parts.length) parts.push('index.html');
  return { ok: true, path: [...parts].join('/') };
}

// 范围请求：只给一段时返回部分内容
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m) return null;
  const start = m[1] === '' ? null : +m[1];
  const end = m[2] === '' ? null : +m[2];
  if (start === null && end === null) return null;
  if (start === null) {
    const n = Math.min(end, size);
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  if (start >= size) return { unsatisfiable: true };
  const e = end === null ? size - 1 : Math.min(end, size - 1);
  if (e < start) return { unsatisfiable: true };
  return { start, end: e, length: e - start + 1 };
}

// 条件请求：指纹没变就返回未修改
export function notModified(ifNoneMatch, current) {
  if (!ifNoneMatch) return false;
  return String(ifNoneMatch).replace(/^W\//, '') === String(current);
}
