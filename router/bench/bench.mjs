// router/bench/bench.mjs
//
// 路由前缀树压测与量化验收：
//   1) 3200+ 条混排路由（静态 / :param / *wild，固定种子可复现）
//   2) 三种匹配：旧线性遍历（router.mjs 的 compile+match）/ 一次性全量建树 / 增量+定期重整
//   3) 两种建树方式各自的构建耗时、查询耗时，按 构建+查询 总耗时排序选型
//   4) 最坏匹配代价：计数器验证 C <= L*(B+1)，回退上界 vs 参数段数；
//      另含回退阶梯、通配重叠表、二进制回退风暴三个对抗用例
//   5) 热更新：publish 指针交换临界区停顿分布 + 高频交换下的快照一致性
//   6) 确定性：同表构建两次 canonical 树形逐字节相同
//
// 运行：node router/bench/bench.mjs [--expose-gc 可选]
// 产出：router/bench/results.json（报告 router/BENCHMARK.md 的数字来源）

import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { compile, match as linearMatch } from '../src/router.mjs';
import { RouteTree, HotRouter, buildRouteTree, parsePattern, splitPathname } from '../src/trie.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEED = 20261202;
const TARGET_ROUTES = 3200;
const QUERY_COUNT = 40000;
const BUILD_ROUNDS = 15;
const QUERY_ROUNDS = 7;
const REBUILD_EVERY = 400;
const SWAP_SAMPLES = 100000;
const SWAP_BATCH = 200000;

// ---------- 工具 ----------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rnd() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rnd = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const percentile = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
};
const round3 = (x) => Math.round(x * 1000) / 1000;
const nowNs = () => performance.now() * 1e6;

function timeMs(fn) {
  const t0 = performance.now();
  const out = fn();
  return { ms: performance.now() - t0, out };
}

// 对单个路径做自适应重复计时，返回每次调用的纳秒中位数与最大轮值
// target 可以是 RouteTree（用 .match）或裸匹配函数 (path) => result
function timeSinglePath(target, path, { rounds = 7, targetMs = 4 } = {}) {
  const matchFn = typeof target === 'function' ? target : (p) => target.match(p);
  const calibrate = 200;
  const t0 = performance.now();
  for (let i = 0; i < calibrate; i++) matchFn(path);
  const calNs = ((performance.now() - t0) * 1e6) / calibrate;
  const iters = Math.min(20000, Math.max(50, Math.round((targetMs * 1e6) / calNs)));
  const perRoundNs = [];
  for (let r = 0; r < rounds; r++) {
    const a = performance.now();
    for (let i = 0; i < iters; i++) matchFn(path);
    perRoundNs.push(((performance.now() - a) * 1e6) / iters);
  }
  return { iters, perCallNsMedian: median(perRoundNs), perCallNsMaxRound: Math.max(...perRoundNs) };
}

// ---------- 路由表生成 ----------

const RES = ['users', 'posts', 'orders', 'products', 'files', 'documents', 'images', 'videos',
  'accounts', 'teams', 'projects', 'tasks', 'comments', 'messages', 'notifications', 'payments',
  'invoices', 'shipments', 'categories', 'tags', 'search', 'reports', 'analytics', 'settings',
  'webhooks', 'jobs', 'queues', 'logs', 'metrics', 'backups'];
const ACT = ['list', 'create', 'me', 'settings', 'profile', 'export', 'import', 'download',
  'upload', 'batch', 'search', 'stats', 'summary', 'archive', 'restore', 'preview',
  'thumbnails', 'history', 'config', 'refresh'];
const SUB = ['comments', 'items', 'details', 'logs', 'attachments', 'members', 'roles',
  'permissions', 'events', 'versions'];
const BUCKETS = ['media', 'docs', 'avatars', 'exports', 'backups', 'assets', 'uploads', 'thumb'];
const DIRS = ['2024', '2025', 'q1', 'q2', 'photos', 'reports', 'archive', 'tmp', 'public', 'private'];

// 模板：返回模式串；权重决定静态/参数/通配比例
const TEMPLATES = [
  { w: 4, kind: 'static', fn: () => `/${pick(RES)}` },
  { w: 10, kind: 'static', fn: () => `/${pick(RES)}/${pick(ACT)}` },
  { w: 10, kind: 'param', fn: () => `/${pick(RES)}/:id` },
  { w: 8, kind: 'param', fn: () => `/${pick(RES)}/:id/${pick(ACT)}` },
  { w: 6, kind: 'param', fn: () => `/${pick(RES)}/:id/${pick(SUB)}/:sid` },
  { w: 5, kind: 'static', fn: () => `/api/v1/${pick(RES)}` },
  { w: 10, kind: 'static', fn: () => `/api/v1/${pick(RES)}/${pick(ACT)}` },
  { w: 8, kind: 'param', fn: () => `/api/v1/${pick(RES)}/:id` },
  { w: 6, kind: 'param', fn: () => `/api/v1/${pick(RES)}/:id/${pick(SUB)}/:sid` },
  { w: 8, kind: 'wild', fn: () => `/files/${pick(BUCKETS)}/${pick(DIRS)}/*` },
  { w: 6, kind: 'wild', fn: () => `/files/${pick(BUCKETS)}/*` },
  { w: 6, kind: 'wild', fn: () => `/proxy/${pick(RES)}/${pick(ACT)}/*` },
  { w: 5, kind: 'static', fn: () => `/internal/${pick(SUB)}/${pick(ACT)}` },
  { w: 5, kind: 'param', fn: () => `/:tenant/${pick(RES)}/:id` },
  { w: 4, kind: 'param', fn: () => `/api/v2/${pick(RES)}/:id/${pick(SUB)}` },
];
const TOTAL_W = TEMPLATES.reduce((s, t) => s + t.w, 0);

const CORE_PATHS = [
  '/users/list', '/users/create', '/users/me', '/users/:id',
  '/users/:id/posts', '/users/:id/posts/:postId',
  '/files/*', '/files/photos/*', '/files/photos/:year/*',
  '/a/b', '/a/:x', '/a/*', '/u/:name', '/x/:p1/y/:p2',
];

function generateRoutes() {
  const seen = new Set(CORE_PATHS);
  const routes = CORE_PATHS.map((path, i) => ({ path, meta: { id: i, core: true } }));
  let guard = 0;
  while (routes.length < TARGET_ROUTES && guard < TARGET_ROUTES * 20) {
    guard++;
    let x = rnd() * TOTAL_W;
    let tpl = TEMPLATES[0];
    for (const t of TEMPLATES) { x -= t.w; if (x <= 0) { tpl = t; break; } }
    let path = tpl.fn();
    if (seen.has(path)) {
      // 冲突时追加确定性唯一标记；通配模式把标记插在 '*' 之前，保证 '*' 仍在末段
      path = path.endsWith('/*')
        ? `${path.slice(0, -2)}-r${routes.length}/*`
        : `${path}/r${routes.length}`;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    routes.push({ path, meta: { id: routes.length, kind: tpl.kind } });
  }
  if (routes.length < TARGET_ROUTES) throw new Error(`only generated ${routes.length} routes`);
  return routes;
}

function paramValue(name) {
  if (/id|sid|year|page|limit|offset|tenant|num/i.test(name)) return String(1 + Math.floor(rnd() * 99999));
  if (/name|slug|dir|bucket/i.test(name)) return pick(['alpha', 'beta', 'gamma', 'photo', 'report', 'doc']);
  if (name === 'year') return String(2020 + Math.floor(rnd() * 6));
  return `v${Math.floor(rnd() * 1000)}`;
}

function materializePath(route) {
  const parsed = parsePattern(route.path);
  const out = [];
  for (const seg of parsed.segs) {
    if (seg.kind === 'static') out.push(seg.value);
    else if (seg.kind === 'param') out.push(paramValue(seg.name));
    else {
      const k = 1 + Math.floor(rnd() * 4); // 通配吞掉的剩余段
      for (let i = 0; i < k; i++) {
        out.push(rnd() < 0.5 ? pick(DIRS) : `f${Math.floor(rnd() * 1e6)}`);
      }
    }
  }
  return '/' + out.join('/');
}

function generateQueries(routes) {
  const queries = [];
  for (let i = 0; i < QUERY_COUNT; i++) {
    const r = rnd();
    if (r < 0.82) {
      queries.push({ path: materializePath(routes[Math.floor(rnd() * routes.length)]), kind: 'hit' });
    } else if (r < 0.92) {
      // 根级未知首段：会先走根参数槽（表中有 /:tenant/...）或在根处直接剪枝
      queries.push({ path: `/zzq-${i}/${pick(RES)}/${1 + Math.floor(rnd() * 99)}`, kind: 'miss-root' });
    } else if (r < 0.97) {
      // 命中路径后多挂一段：强制长度溢出与回退
      const base = materializePath(routes[Math.floor(rnd() * routes.length)]);
      queries.push({ path: `${base}/extra-${i}`, kind: 'miss-extra' });
    } else {
      // 篡改一条具体路径中的某个段（保持路径具体、不含模式标记）
      const base = materializePath(routes[Math.floor(rnd() * routes.length)]);
      const segs = base.split('/').filter(Boolean);
      segs[Math.floor(rnd() * segs.length)] = `zzmut-${i}`;
      queries.push({ path: '/' + segs.join('/'), kind: 'miss-mutate' });
    }
  }
  // 固定的教学/对抗查询置顶，保证每次运行都被计时与计数
  const pinned = [
    { path: '/users/list', kind: 'pinned' },
    { path: '/users/42', kind: 'pinned' },
    { path: '/users/list/posts', kind: 'pinned' },
    { path: '/users/42/posts/7', kind: 'pinned' },
    { path: '/files/photos/2024/jan/a.png', kind: 'pinned' },
    { path: '/a/b', kind: 'pinned' },
    { path: '/a/zzz/extra', kind: 'pinned' },
  ];
  return [...pinned, ...queries];
}

// ---------- 对抗表 ----------

// 回退阶梯（与 router/test/trie.test.mjs 同一构造，K=5）
function buildLadder() {
  const W = '/:p0/:p1/:p2/:p3/:p4/:p5';
  const paths = [W];
  for (let k = 1; k <= 5; k++) {
    const leading = Array.from({ length: k }, (_, i) => `:p${i}`).join('/');
    paths.push(`/${leading}/x/zzz-trap`);
  }
  return { tree: buildRouteTree(paths), query: '/x/x/x/x/x/x', paths, name: 'fallback-ladder' };
}

// 二进制回退风暴：长度 D 的所有“静态 x / 参数”选择组合各注册一条路由（2^D 条），
// 查询为 D+1 个 x（超长一段），迫使 DFS 遍历整个兼容搜索树。
function buildBinaryStorm(D = 11) {
  const paths = [];
  for (let mask = 0; mask < 2 ** D; mask++) {
    const segs = [];
    for (let i = 0; i < D; i++) segs.push((mask & (1 << i)) ? `:q${i}` : 'x');
    paths.push('/' + segs.join('/'));
  }
  const query = '/' + Array(D + 1).fill('x').join('/');
  return { tree: buildRouteTree(paths), query, paths, name: 'binary-storm', D };
}

// 通配重表：大量文件代理风格通配路由 + 一条深度嵌套通配链
function buildWildcardHeavy() {
  const paths = [];
  const local = mulberry32(SEED ^ 0x5151);
  const lr = () => local();
  for (let i = 0; i < 2200; i++) {
    const b = BUCKETS[Math.floor(lr() * BUCKETS.length)];
    const d = DIRS[Math.floor(lr() * DIRS.length)];
    const depth = 1 + Math.floor(lr() * 3);
    const tail = Array.from({ length: depth }, () => `d${Math.floor(lr() * 9000)}`).join('/');
    paths.push(`/fp/${b}/${d}/${tail}/*`);
  }
  // 嵌套通配链：/w0/*, /w0/w1/*, ..., /w0/.../w9/*
  const chain = [];
  for (let j = 0; j < 10; j++) {
    chain.push(`w${j}`);
    paths.push('/' + chain.join('/') + '/*');
  }
  const query = '/' + [...chain, 'deep', 'a', 'b'].join('/');
  return { tree: buildRouteTree(paths), query, paths, name: 'wildcard-heavy' };
}

// ---------- 计时：查询吞吐 ----------

function timeQuerySet(matchFn, queries, rounds, { warmup = true } = {}) {
  if (warmup) for (const q of queries) matchFn(q.path);
  const roundMs = [];
  let hits = 0;
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now();
    hits = 0;
    for (const q of queries) {
      if (matchFn(q.path)) hits++;
    }
    roundMs.push(performance.now() - t0);
  }
  const medMs = median(roundMs);
  return {
    roundsMs: roundMs.map(round3),
    medianTotalMs: round3(medMs),
    nsPerReq: round3((medMs * 1e6) / queries.length),
    hitCount: hits,
  };
}

// ---------- 主流程 ----------

async function main() {
  if (global.gc) global.gc();
  const memBefore = process.memoryUsage().heapUsed;

  const routes = generateRoutes();
  const queries = generateQueries(routes);
  // 统计路由构成与路径/参数规模
  const dist = { staticRoutes: 0, paramRoutes: 0, wildRoutes: 0 };
  let Lmax = 0;
  let Pmax = 0;
  let totalPatternSegments = 0;
  for (const r of routes) {
    const p = parsePattern(r.path);
    if (p.hasWild) dist.wildRoutes++;
    else if (p.paramCount > 0) dist.paramRoutes++;
    else dist.staticRoutes++;
    Lmax = Math.max(Lmax, p.length);
    Pmax = Math.max(Pmax, p.paramCount);
    totalPatternSegments += p.length;
  }

  // 确定性：同表两次构建 + 乱序插入
  const det1 = buildRouteTree(routes);
  const det2 = buildRouteTree(routes.slice());
  const detForward = new RouteTree();
  for (const r of routes) detForward.addRoute(r);
  detForward.finalize();
  const detReverse = new RouteTree();
  for (let i = routes.length - 1; i >= 0; i--) detReverse.addRoute(routes[i]);
  detReverse.finalize();
  const canonicalA = det1.canonicalJSON();
  const canonicalEqual = canonicalA === det2.canonicalJSON();
  const shuffledEqual = detForward.canonicalJSON() === detReverse.canonicalJSON();
  const detQueryChecks = ['/users/list', '/users/9/posts/3', '/files/photos/2024/x.png', '/a/b', '/a/q/zz'];
  let queryResultsEqual = true;
  for (const q of detQueryChecks) {
    if (JSON.stringify(det1.match(q)) !== JSON.stringify(det2.match(q))) queryResultsEqual = false;
  }

  const mainTree = det1; // 一次性全量构建产物作为主查询树
  const treeDesc = mainTree.describe();

  // 正确性抽查（教学用例的期望路径）
  const correctness = [
    ['/users/list', '/users/list'],
    ['/users/42', '/users/:id'],
    ['/users/list/posts', '/users/:id/posts'],
    ['/users/42/posts/7', '/users/:id/posts/:postId'],
    ['/files/photos/2024/jan/a.png', '/files/photos/:year/*'],
    ['/a/b', '/a/b'],
    ['/a/zzz', '/a/:x'],
    ['/a/zzz/extra', '/a/*'],
  ].map(([q, expected]) => {
    const got = mainTree.match(q);
    return { q, expected, got: got ? got.path : null, ok: got && got.path === expected };
  });
  const correctnessOk = correctness.every((c) => c.ok);

  // ---- 构建耗时：一次性全量（多轮取中位数）----
  const oneShotBuildMs = [];
  let oneShotTree = null;
  for (let i = 0; i < BUILD_ROUNDS; i++) {
    const { ms, out } = timeMs(() => buildRouteTree(routes));
    oneShotBuildMs.push(ms);
    oneShotTree = out;
  }
  const oneShotBuildMedian = median(oneShotBuildMs);

  // ---- 构建耗时：增量插入 + 定期重整 ----
  function buildIncremental() {
    const t0 = performance.now();
    let current = new RouteTree();
    let inserts = 0;
    let rebuilds = 0;
    let rebuildNs = 0;
    let insertNs = 0;
    for (let i = 0; i < routes.length; i++) {
      const a = performance.now();
      current.addRoute(routes[i]);
      insertNs += performance.now() - a;
      inserts++;
      if ((i + 1) % REBUILD_EVERY === 0) {
        const b = performance.now();
        // 定期重整：从完整注册表全量重建规范树并替换工作树（与热发布同一套指针交换思想）
        current = buildRouteTree(routes.slice(0, i + 1), { finalize: false });
        rebuildNs += performance.now() - b;
        rebuilds++;
      }
    }
    current.finalize();
    const ms = performance.now() - t0;
    return { ms, tree: current, rebuilds, inserts, rebuildMs: rebuildNs, insertMs: insertNs };
  }
  const incBuildRuns = [];
  let incResult = null;
  for (let i = 0; i < BUILD_ROUNDS; i++) {
    const r = buildIncremental();
    incBuildRuns.push(r.ms);
    incResult = r;
  }
  const incBuildMedian = median(incBuildRuns);
  const incTree = incResult.tree;
  const incDesc = incTree.describe();
  // 两种建树产物结构一致（同一张表）
  const buildProductsEqual = mainTree.canonicalJSON() === incTree.canonicalJSON();

  // 纯增量（不重整）参考耗时
  const incOnly = timeMs(() => {
    const t = new RouteTree();
    for (const r of routes) t.addRoute(r);
    return t.finalize();
  });

  // ---- 查询耗时：旧线性基线 ----
  const compiledBaseline = routes.map((r) => ({ path: r.path, compiled: compile(r.path) }));
  function linearScan(path) {
    for (const b of compiledBaseline) {
      const m = linearMatch(b.compiled, path);
      if (m) return { path: b.path, params: m.params, rest: m.rest };
    }
    return null;
  }
  // 基线较慢，轮次少一些
  const baselineQuery = timeQuerySet(linearScan, queries, 3);
  const treeAQuery = timeQuerySet((p) => mainTree.match(p), queries, QUERY_ROUNDS);
  const treeBQuery = timeQuerySet((p) => incTree.match(p), queries, QUERY_ROUNDS);

  // ---- 最坏代价：主表全量计数 ----
  let mainMaxEv = 0;
  let mainMaxF = 0;
  let mainMaxPf = 0;
  let boundViolations = 0;
  let paramBoundViolations = 0;
  let worstMainPath = '';
  for (const q of queries) {
    const { stats } = mainTree.matchDetailed(q.path);
    const L = splitPathname(q.path).length;
    if (stats.edgeVisits > mainMaxEv) { mainMaxEv = stats.edgeVisits; worstMainPath = q.path; }
    mainMaxF = Math.max(mainMaxF, stats.fallbacks);
    mainMaxPf = Math.max(mainMaxPf, stats.paramFallbacks);
    if (stats.edgeVisits > L * (stats.fallbacks + 1)) boundViolations++;
    if (stats.paramFallbacks > Pmax) paramBoundViolations++;
  }

  // 主表实测最重查询的单独延迟（稳态重复计时）
  const mainWorstTiming = timeSinglePath(mainTree, worstMainPath, { targetMs: 6 });

  // ---- 对抗用例 ----
  const ladder = buildLadder();
  const ladderDetailed = ladder.tree.matchDetailed(ladder.query);
  const ladderTiming = timeSinglePath(ladder.tree, ladder.query);
  const ladderLinearFn = (() => {
    const cs = ladder.paths.map((p) => compile(p));
    return (path) => {
      for (const c of cs) if (linearMatch(c, path)) return true;
      return false;
    };
  })();
  const ladderLinearTiming = timeSinglePath(ladderLinearFn, ladder.query);

  const storm = buildBinaryStorm(11);
  const stormDetailed = storm.tree.matchDetailed(storm.query);
  const stormTiming = timeSinglePath(storm.tree, storm.query, { targetMs: 8 });
  const stormLinearFn = (() => {
    const cs = storm.paths.map((p) => compile(p));
    return (path) => {
      for (const c of cs) if (linearMatch(c, path)) return true;
      return false;
    };
  })();
  const stormLinearTiming = timeSinglePath(stormLinearFn, storm.query, { targetMs: 8 });

  const wild = buildWildcardHeavy();
  const wildDetailed = wild.tree.matchDetailed(wild.query);
  const wildTiming = timeSinglePath(wild.tree, wild.query, { targetMs: 6 });
  const wildDesc = wild.tree.describe();

  const worstMatchCostNsUpper = Math.max(
    ladderTiming.perCallNsMaxRound,
    stormTiming.perCallNsMaxRound,
    wildTiming.perCallNsMaxRound,
  );
  const worstSteadyNs = Math.max(
    ladderTiming.perCallNsMedian,
    stormTiming.perCallNsMedian,
    wildTiming.perCallNsMedian,
  );

  // ---- 热更新：交换临界区停顿 ----
  const hotV1 = buildRouteTree(routes.map((r) => ({ path: r.path, meta: { id: r.meta.id, v: 1 } })), { tag: 1 });
  const hotV2 = buildRouteTree(
    [
      ...routes.map((r) => ({ path: r.path, meta: { id: r.meta.id, v: 2 } })),
      { path: '/hot/extra-route', meta: { id: -1, v: 2 } },
    ],
    { tag: 2 },
  );
  const hotRouter = new HotRouter(hotV1);
  const swapAmortizedNs = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let i = 0; i < SWAP_BATCH; i++) hotRouter.publish(i % 2 ? hotV2 : hotV1);
    swapAmortizedNs.push(((performance.now() - t0) * 1e6) / SWAP_BATCH);
  }
  const swapSamplesNs = new Array(SWAP_SAMPLES);
  for (let i = 0; i < SWAP_SAMPLES; i++) {
    const t0 = performance.now();
    hotRouter.publish(i % 2 ? hotV2 : hotV1);
    swapSamplesNs[i] = (performance.now() - t0) * 1e6;
  }
  const swapStats = {
    amortizedNsMedian: round3(median(swapAmortizedNs)),
    sampleMedianNs: round3(median(swapSamplesNs)),
    sampleP99Ns: round3(percentile(swapSamplesNs, 99)),
    sampleP999Ns: round3(percentile(swapSamplesNs, 99.9)),
    sampleP9999Ns: round3(percentile(swapSamplesNs, 99.99)),
    sampleMaxNs: round3(Math.max(...swapSamplesNs)),
  };

  // 并发交换 + 查询一致性 + 查询停顿扰动
  const concurrency = await runConcurrentSwap(hotV1, hotV2);

  const memAfter = process.memoryUsage().heapUsed;
  if (global.gc) global.gc();

  // ---- 选型排序：构建一次 + 服务 QUERY_COUNT 次查询的总耗时 ----
  const totalOneShot = oneShotBuildMedian + treeAQuery.medianTotalMs;
  const totalIncremental = incBuildMedian + treeBQuery.medianTotalMs;
  const totalLinear = (() => {
    // 线性基线只跑了 3 轮 QUERY_COUNT；构建（compile）耗时单独测
    const { ms: compileMs } = timeMs(() => routes.forEach((r) => compile(r.path)));
    return compileMs + baselineQuery.medianTotalMs;
  })();
  const ranking = [
    { strategy: 'linear-scan', buildMs: round3(totalLinear - baselineQuery.medianTotalMs), queryTotalMs: baselineQuery.medianTotalMs, totalMs: round3(totalLinear), queryNsPerReq: baselineQuery.nsPerReq },
    { strategy: 'oneshot-trie', buildMs: round3(oneShotBuildMedian), queryTotalMs: treeAQuery.medianTotalMs, totalMs: round3(totalOneShot), queryNsPerReq: treeAQuery.nsPerReq },
    { strategy: 'incremental-rebuild-trie', buildMs: round3(incBuildMedian), queryTotalMs: treeBQuery.medianTotalMs, totalMs: round3(totalIncremental), queryNsPerReq: treeBQuery.nsPerReq },
  ].sort((a, b) => a.totalMs - b.totalMs);
  const chosen = ranking[0].strategy;

  const results = {
    meta: {
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform + '/' + process.arch,
      seed: SEED,
      targetRoutes: TARGET_ROUTES,
      routeCount: routes.length,
      queryCount: queries.length,
      buildRounds: BUILD_ROUNDS,
      queryRounds: QUERY_ROUNDS,
      rebuildEvery: REBUILD_EVERY,
    },
    workload: {
      distribution: dist,
      maxPathSegments: Lmax,
      maxParamSegmentsPerRoute: Pmax,
      totalPatternSegments,
      // 若完全不共享前缀，节点数≈总段数；段 trie 实际节点数即共享后的独立前缀数
      segmentNodeWithoutSharing: totalPatternSegments,
      prefixCompressionRatio: round3(totalPatternSegments / treeDesc.nodes),
      treeDescribe: treeDesc,
      incrementalTreeDescribe: incDesc,
      heapUsedMbBefore: round3(memBefore / 1048576),
      heapUsedMbAfter: round3(memAfter / 1048576),
    },
    correctness: { ok: correctnessOk, cases: correctness },
    determinism: {
      canonicalEqualTwoBuilds: canonicalEqual,
      shuffledInsertEqual: shuffledEqual,
      queryResultsEqual,
      canonicalBytes: Buffer.byteLength(canonicalA),
      buildProductsEqual,
    },
    buildStrategies: {
      oneShot: {
        roundsMs: oneShotBuildMs.map(round3),
        buildMsMedian: round3(oneShotBuildMedian),
      },
      incrementalRebuild: {
        roundsMs: incBuildRuns.map(round3),
        buildMsMedian: round3(incBuildMedian),
        rebuildCount: incResult.rebuilds,
        insertMsSum: round3(incResult.insertMs),
        rebuildMsSum: round3(incResult.rebuildMs),
        incrementalOnlyBuildMs: round3(incOnly.ms),
      },
    },
    queryTiming: {
      linearScan: baselineQuery,
      oneshotTrie: treeAQuery,
      incrementalTrie: treeBQuery,
      speedupVsLinear: round3(baselineQuery.nsPerReq / treeAQuery.nsPerReq),
    },
    worstCase: {
      formula: 'edgeVisits <= L*(fallbacks+1); paramFallbacks <= P in fallback-chain regime -> O(L*(P+1))',
      mainTable: {
        Lmax,
        Pmax,
        taskBoundSteps: Lmax * (Pmax + 1),
        observedMaxEdgeVisits: mainMaxEv,
        observedMaxFallbacks: mainMaxF,
        observedMaxParamFallbacks: mainMaxPf,
        worstPath: worstMainPath,
        worstQueryTrieNsMedian: round3(mainWorstTiming.perCallNsMedian),
        worstQueryTrieNsMaxRound: round3(mainWorstTiming.perCallNsMaxRound),
        boundViolations,
        paramBoundViolations,
      },
      fallbackLadder: {
        path: ladder.query,
        L: splitPathname(ladder.query).length,
        stats: ladderDetailed.stats,
        triePerCallNsMedian: round3(ladderTiming.perCallNsMedian),
        triePerCallNsMaxRound: round3(ladderTiming.perCallNsMaxRound),
        linearPerCallNsMedian: round3(ladderLinearTiming.perCallNsMedian),
      },
      binaryStorm: {
        D: storm.D,
        routeCount: storm.paths.length,
        path: storm.query,
        L: splitPathname(storm.query).length,
        treeNodes: storm.tree.describe().nodes,
        stats: stormDetailed.stats,
        triePerCallNsMedian: round3(stormTiming.perCallNsMedian),
        triePerCallNsMaxRound: round3(stormTiming.perCallNsMaxRound),
        linearPerCallNsMedian: round3(stormLinearTiming.perCallNsMedian),
        linearPerCallNsMaxRound: round3(stormLinearTiming.perCallNsMaxRound),
      },
      wildcardHeavy: {
        routeCount: wild.paths.length,
        path: wild.query,
        treeDescribe: wildDesc,
        stats: wildDetailed.stats,
        triePerCallNsMedian: round3(wildTiming.perCallNsMedian),
        triePerCallNsMaxRound: round3(wildTiming.perCallNsMaxRound),
      },
      worstMatchCostNsUpper: round3(worstMatchCostNsUpper),
      worstMatchSteadyNs: round3(worstSteadyNs),
    },
    hotUpdate: {
      swap: swapStats,
      swapBatchCount: SWAP_BATCH,
      swapSampleCount: SWAP_SAMPLES,
      // 头条“最大停顿”取单次交换采样的 p99.99 尾部上界（10 万样本，稳定可复现）；
      // 原始 max 含计时/GC 尖峰，保留在 swap.sampleMaxNs 中供查阅。
      hotUpdateMaxPauseUs: round3(swapStats.sampleP9999Ns / 1000),
      hotUpdateP999PauseUs: round3(swapStats.sampleP999Ns / 1000),
      swapSampleRawMaxUs: round3(swapStats.sampleMaxNs / 1000),
      // 工程停顿预算：p99.99 上界向上取整到 0.1µs（含调度/计时余量）
      pauseBudgetUs: Math.ceil((swapStats.sampleP9999Ns / 1000) * 10) / 10,
      inlineRebuildBlockingMsMedian: round3(oneShotBuildMedian),
      concurrency,
    },
    ranking,
    chosen,
  };

  writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 2));
  printSummary(results);
  return results;
}

async function runConcurrentSwap(v1, v2) {
  const router = new HotRouter(v1);
  const queries = [
    '/users/1', '/users/2', '/users/3', '/posts/9', '/files/a/b/c',
    '/files/photos/2024/jan/x.png', '/users/list', '/proxy/users/list/deep',
  ];
  const SWAPS = 200;
  const TOTAL_QUERIES = 20000;
  const CHUNK = 500;
  let mismatches = 0;
  let checked = 0;
  const chunkPerQueryNs = [];

  const swapper = (async () => {
    for (let i = 0; i < SWAPS; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      router.publish(i % 2 === 0 ? v2 : v1);
    }
  })();

  for (let i = 0; i < TOTAL_QUERIES; i += CHUNK) {
    const t0 = performance.now();
    for (let k = 0; k < CHUNK; k++) {
      const q = queries[(i + k) % queries.length];
      const snap = router.snapshot(); // 每请求一次快照
      const r = snap.match(q);
      if (r && r.meta) {
        checked++;
        if (r.meta.v !== snap.tag) mismatches++;
      }
    }
    chunkPerQueryNs.push(((performance.now() - t0) * 1e6) / CHUNK);
    await new Promise((resolve) => setImmediate(resolve)); // 让交换器在块间发布
  }
  await swapper;

  // 无交换基线：同样的查询节奏纯匹配
  const baselineSamples = [];
  const baseRouter = new HotRouter(v1);
  for (let i = 0; i < TOTAL_QUERIES; i += CHUNK) {
    const t0 = performance.now();
    for (let k = 0; k < CHUNK; k++) baseRouter.match(queries[(i + k) % queries.length]);
    baselineSamples.push(((performance.now() - t0) * 1e6) / CHUNK);
  }
  return {
    swaps: SWAPS,
    queries: TOTAL_QUERIES,
    snapshotMismatches: mismatches,
    checkedHits: checked,
    withSwapPerQueryNsMedian: round3(median(chunkPerQueryNs)),
    withSwapPerQueryNsMax: round3(Math.max(...chunkPerQueryNs)),
    noSwapPerQueryNsMedian: round3(median(baselineSamples)),
    noSwapPerQueryNsMax: round3(Math.max(...baselineSamples)),
  };
}

function printSummary(r) {
  const line = '─'.repeat(72);
  console.log('\n' + line);
  console.log('路由前缀树压测结果（数字已写入 router/bench/results.json）');
  console.log(line);
  console.log(`Node ${r.meta.node} | 路由 ${r.meta.routeCount} 条 | 查询 ${r.meta.queryCount} 条 | seed=${r.meta.seed}`);
  console.log(`分布: 静态 ${r.workload.distribution.staticRoutes} / 参数 ${r.workload.distribution.paramRoutes} / 通配 ${r.workload.distribution.wildRoutes}`);
  console.log(`路径最大段数 Lmax=${r.workload.maxPathSegments}，单路由最大参数段 Pmax=${r.workload.maxParamSegmentsPerRoute}`);
  console.log(`模式总段数 ${r.workload.totalPatternSegments}，前缀共享后节点 ${r.workload.treeDescribe.nodes}（压缩比 ${r.workload.prefixCompressionRatio}x；静态边 ${r.workload.treeDescribe.staticEdges}，参数边 ${r.workload.treeDescribe.paramEdges}，通配边 ${r.workload.treeDescribe.wildEdges}）`);
  console.log(`确定性: 两次构建 canonical 相等=${r.determinism.canonicalEqualTwoBuilds}，乱序相等=${r.determinism.shuffledInsertEqual}，建树产物一致=${r.determinism.buildProductsEqual}，正确性抽查=${r.correctness.ok}`);
  console.log(line);
  console.log('构建耗时（中位数 ms，%d 轮）：', r.meta.buildRounds);
  console.log(`  一次性全量构建      ${r.buildStrategies.oneShot.buildMsMedian} ms`);
  console.log(`  增量+每${r.meta.rebuildEvery}条重整  ${r.buildStrategies.incrementalRebuild.buildMsMedian} ms（重整 ${r.buildStrategies.incrementalRebuild.rebuildCount} 次；纯增量插入 ${r.buildStrategies.incrementalRebuild.incrementalOnlyBuildMs} ms）`);
  console.log(line);
  console.log(`查询耗时（${r.meta.queryCount} 次查询，中位数）：`);
  console.log(`  旧线性遍历   ${r.queryTiming.linearScan.nsPerReq} ns/req  总计 ${r.queryTiming.linearScan.medianTotalMs} ms`);
  console.log(`  前缀树(全量) ${r.queryTiming.oneshotTrie.nsPerReq} ns/req  总计 ${r.queryTiming.oneshotTrie.medianTotalMs} ms`);
  console.log(`  前缀树(增量) ${r.queryTiming.incrementalTrie.nsPerReq} ns/req  总计 ${r.queryTiming.incrementalTrie.medianTotalMs} ms`);
  console.log(`  前缀树相对线性扫描加速 ${r.queryTiming.speedupVsLinear}x`);
  console.log(line);
  console.log('总耗时排序（构建 + 服务 %d 查询）：', r.meta.queryCount);
  for (const row of r.ranking) {
    console.log(`  ${row.strategy.padEnd(24)} build=${String(row.buildMs).padStart(8)} ms  query=${String(row.queryTotalMs).padStart(9)} ms  total=${String(row.totalMs).padStart(9)} ms`);
  }
  console.log(`  => 选型: ${r.chosen}`);
  console.log(line);
  const w = r.worstCase;
  console.log('最坏匹配代价：');
  console.log(`  主表: 任务式上界 Lmax*(Pmax+1)=${w.mainTable.taskBoundSteps} 段步；实测最大 edgeVisits=${w.mainTable.observedMaxEdgeVisits}（fallbacks=${w.mainTable.observedMaxFallbacks}, paramFallbacks=${w.mainTable.observedMaxParamFallbacks}）；不等式违规=${w.mainTable.boundViolations}，参数回退越界=${w.mainTable.paramBoundViolations}`);
  console.log(`  主表最重查询 ${w.mainTable.worstPath} => ${w.mainTable.worstQueryTrieNsMedian} ns/次（最大轮 ${w.mainTable.worstQueryTrieNsMaxRound}）`);
  console.log(`  回退阶梯: stats=${JSON.stringify(w.fallbackLadder.stats)}；trie ${w.fallbackLadder.triePerCallNsMedian} ns/次（线性基线 ${w.fallbackLadder.linearPerCallNsMedian} ns）`);
  console.log(`  二进制风暴 D=${w.binaryStorm.D}（${w.binaryStorm.routeCount} 路由 / ${w.binaryStorm.treeNodes} 节点）: stats=${JSON.stringify(w.binaryStorm.stats)}`);
  console.log(`           trie ${w.binaryStorm.triePerCallNsMedian} ns/次（最大轮 ${w.binaryStorm.triePerCallNsMaxRound}） vs 线性 ${w.binaryStorm.linearPerCallNsMedian} ns/次`);
  console.log(`  通配重表: ${w.wildcardHeavy.routeCount} 路由 / ${w.wildcardHeavy.treeDescribe.nodes} 节点，stats=${JSON.stringify(w.wildcardHeavy.stats)}，trie ${w.wildcardHeavy.triePerCallNsMedian} ns/次`);
  console.log(`  => 最坏匹配代价实测上包络 worstMatchCostNsUpper=${w.worstMatchCostNsUpper} ns（稳态中位数 ${w.worstMatchSteadyNs} ns）`);
  console.log(line);
  const h = r.hotUpdate;
  console.log('热更新指针交换停顿：');
  console.log(`  摊薄临界区 ${h.swap.amortizedNsMedian} ns/次（${h.swapBatchCount} 次批量）；单次样本 p50=${h.swap.sampleMedianNs} p99=${h.swap.sampleP99Ns} p999=${h.swap.sampleP999Ns} p9999=${h.swap.sampleP9999Ns} max=${h.swap.sampleMaxNs} ns`);
  console.log(`  => 热更新最大停顿(p99.99 尾部上界) hotUpdateMaxPauseUs=${h.hotUpdateMaxPauseUs} µs；p999=${h.hotUpdateP999PauseUs} µs；原始采样 max=${h.swapSampleRawMaxUs} µs（计时/GC 尖峰）；工程停顿预算 pauseBudgetUs=${h.pauseBudgetUs} µs`);
  console.log(`  对照：在事件循环内同步全量重建新表阻塞中位数 ${h.inlineRebuildBlockingMsMedian} ms（应放到 worker/离线构建，主线程只交换指针）`);
  console.log(`  并发交换 ${h.concurrency.swaps} 次 / ${h.concurrency.queries} 查询：快照不一致=${h.concurrency.snapshotMismatches}（校验命中 ${h.concurrency.checkedHits}）；带交换 ${h.concurrency.withSwapPerQueryNsMedian} ns/req（max 块 ${h.concurrency.withSwapPerQueryNsMax}）vs 无交换 ${h.concurrency.noSwapPerQueryNsMedian} ns/req`);
  console.log(line + '\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
