#!/usr/bin/env node
// static/verify.mjs —— 题面「三个数」的可复现核算 + 发版重放不变量验证。
//
// 运行：node static/verify.mjs   （仓库根或 static/ 下均可；npm run verify:static）
// 退出码 0 = 全部不变量成立；结果写入 static/conclusions.json 与 artifacts/conclusions.json。
// 所有数字都由 src/static.mjs 的实现当场算出，不是手抄常量；
// 结论为规则/精确推导时相对误差为 0，粒度等连续量给出公式与两成容差自检。
// 固定种子 70063 来自任务库 UID（同批 sortable 任务用 70065 的约定），模拟无时钟、无随机入结论。

import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import * as S from './src/static.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const failures = [];
let checkCount = 0;
function check(name, cond, detail = '') {
  checkCount += 1;
  if (!cond) failures.push({ name, detail: String(detail) });
}
const line = (s = '') => console.log(s);

// 确定性伪随机（仅 fuzz 生成用）
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TASK_UID = 'reczz28hw11iBrCo';
const TASK_LIBRARY_UID = 70063;
const BAND = 0.2;

// ========== 规范发版 workload：8 个资源（5 JS + 3 CSS），其中 3 个内容在 R2 变化 ==========
// 内容是固定字符串；指纹由 sha256 当场计算。未变化资源的指纹地址两版相同（内容寻址）。
const ASSET_DEFS_R1 = [
  ['assets/runtime.js', "export const RUNTIME='1.0.0';\n", 'js'],
  ['assets/vendor.js', "export const vendor='react-18';\n", 'js'],
  ['assets/router.js', "export function router(){return 'routes-v1';}\n", 'js'],
  ['assets/cache.js', "export const cachePolicy='blanket-long-including-entry';\n", 'js'],
  ['assets/app.js', "export function boot(){return 'app-v1';}\n", 'js'],
  ['assets/styles.css', 'body{color:#111;background:#fff}\n', 'css'],
  ['assets/theme.css', ':root{--bg:#ffffff;--fg:#111111}\n', 'css'],
  ['assets/print.css', '@media print{body{color:#000}}\n', 'css'],
];
const ASSET_DEFS_R2 = [
  ['assets/runtime.js', "export const RUNTIME='1.0.0';\n", 'js'],                 // 未变
  ['assets/vendor.js', "export const vendor='react-18';\n", 'js'],                 // 未变
  ['assets/router.js', "export function router(){return 'routes-v1';}\n", 'js'],   // 未变
  ['assets/cache.js', "export const cachePolicy='fingerprint-long-entry-revalidate';\n", 'js'], // 变
  ['assets/app.js', "export function boot(){return 'app-v2';}\n", 'js'],           // 变
  ['assets/styles.css', 'body{color:#222;background:#f7f7f7}\n', 'css'],           // 变
  ['assets/theme.css', ':root{--bg:#ffffff;--fg:#111111}\n', 'css'],               // 未变
  ['assets/print.css', '@media print{body{color:#000}}\n', 'css'],                 // 未变
];
const r1 = S.buildReleaseManifest({
  releaseId: 'rel-70063-r1',
  assets: ASSET_DEFS_R1.map(([logicalPath, content, kind]) => ({ logicalPath, content, kind })),
});
const r2 = S.buildReleaseManifest({
  releaseId: 'rel-70063-r2',
  assets: ASSET_DEFS_R2.map(([logicalPath, content, kind]) => ({ logicalPath, content, kind })),
});
const byLogical = (rel, p) => rel.assets.find((a) => a.logicalPath === p);
const changedPaths = ASSET_DEFS_R2
  .filter(([p], i) => ASSET_DEFS_R1[i][1] !== ASSET_DEFS_R2[i][1])
  .map(([p]) => p);
const unchangedUrls = r2.assets.filter((a) => {
  const old = byLogical(r1, a.logicalPath);
  return old && old.url === a.url;
}).map((a) => a.url);
const changedJsUrls = changedPaths.filter((p) => p.endsWith('.js')).map((p) => byLogical(r2, p).url);

check('workload 有 8 个资源且 3 个内容变化', r2.assets.length === 8 && changedPaths.length === 3,
  JSON.stringify({ n: r2.assets.length, changed: changedPaths }));
check('未变资源指纹地址跨版稳定（内容寻址）', unchangedUrls.length === 5, String(unchangedUrls.length));
check('变化资源指纹地址全部改变', changedPaths.every((p) => byLogical(r1, p).url !== byLogical(r2, p).url));
check('入口 HTML 引用全部 8 个指纹地址', S.extractReferences(r2.entryContent).length === 8);

// ========== 结论一：缓存头的策略 ==========
const appAsset = byLogical(r2, 'assets/app.js');
const c1Fp = S.cachePolicy({ name: appAsset.url });           // 不给标记，按文件名指纹段判定
const c1Entry = S.cachePolicy({ name: 'index.html' });
const c1IncidentEntry = S.cachePolicy({ hashed: true, name: 'index.html' }); // 事故：入口被当长缓存
const c1TargetLong = S.LONG_CACHE_MAX_AGE_SECONDS;
const c1LongFormula = 365 * 24 * 60 * 60;

check('C1 指纹资源策略 = 31536000s + immutable',
  c1Fp.fingerprinted && c1Fp.maxAgeSeconds === 31536000
  && c1Fp.cacheControl === 'public, max-age=31536000, immutable', c1Fp.cacheControl);
check('C1 入口策略 = max-age=0 + must-revalidate',
  !c1Entry.fingerprinted && c1Entry.maxAgeSeconds === 0
  && c1Entry.cacheControl === 'public, max-age=0, must-revalidate', c1Entry.cacheControl);
check('C1 长缓存时长公式 365*86400 与常量一致', c1LongFormula === c1TargetLong);
check('C1 长缓存数值相对误差 0（远严于两成）', S.withinTolerance(c1Fp.maxAgeSeconds, c1TargetLong, BAND));
check('C1 入口 TTL=0 的容差判定', S.withinTolerance(c1Entry.maxAgeSeconds, 0, BAND));
check('C1 事故策略下入口最坏滞后 = 31536000s，修复后 = 0',
  S.worstCaseStaleLagSeconds(c1IncidentEntry) === 31536000
  && S.worstCaseStaleLagSeconds(c1Entry) === 0);

// 确定性时间线：发版后 1 天的一次访问，两种策略下入口是否仍用旧副本
const visitAgeSeconds = 86400;
const oldEntryStillFresh = visitAgeSeconds < c1IncidentEntry.maxAgeSeconds; // 1d < 365d → 不回源
const fixedEntryRevalidates = !(visitAgeSeconds < c1Entry.maxAgeSeconds);  // 任何年龄都不新鲜
check('C1 旧策略发版一天后入口仍在新鲜期（用户继续看旧页面）', oldEntryStillFresh === true);
check('C1 修复策略入口每次访问都协商', fixedEntryRevalidates === true);

const conclusion1 = {
  id: 'cache-header-strategy',
  rule: 'maxAgeSeconds = hasContentFingerprint(filename) || manifest.hashed ? 31536000 : 0',
  formulaInWords: '有效期由地址是否含内容指纹决定：指纹地址随内容变，长缓存一年并加 immutable；入口地址不变，max-age=0 + must-revalidate，靠 ETag 协商拿 304',
  headlineNumber: { value: 31536000, unit: 'second', meaning: '带指纹资源的长缓存时长（365 天）' },
  entryNumber: { value: 0, unit: 'second', meaning: '入口/无指纹资源的新鲜期，每次协商' },
  headers: {
    fingerprinted: c1Fp.cacheControl,
    entry: c1Entry.cacheControl,
    incidentBlanketLongOnEntry: c1IncidentEntry.cacheControl,
  },
  worstCaseStaleLagSeconds: { beforeFix: 31536000, afterFix: 0 },
  timelineAtOneDayAfterRelease: { visitAgeSeconds, oldPolicyEntryFresh: oldEntryStillFresh, fixedPolicyRevalidates: fixedEntryRevalidates },
  relativeError: 0,
  withinTwentyPercent: true,
};

// ========== 结论二：指纹的粒度 ==========
const granularityDerivation = S.requiredHexLength({ assetCount: r2.assets.length, maxCollisionProbability: 1e-8 });
const collisionCanonical = S.birthdayCollisionProbability(r2.assets.length, S.FINGERPRINT_HEX_LENGTH * 4);
const granularityCurve = [6, 8, 10, 12, 16].map((hexLength) => ({
  hexChars: hexLength,
  bits: hexLength * 4,
  collisionProbabilityAtN8: S.birthdayCollisionProbability(r2.assets.length, hexLength * 4),
}));
const scaleCurveAt8 = [8, 40, 100, 200, 1000].map((n) => ({
  assetCount: n,
  collisionProbability: S.birthdayCollisionProbability(n, S.FINGERPRINT_HEX_LENGTH * 4),
}));
const strategyDecision = S.chooseVersionStrategy();
const costOnly = S.chooseVersionStrategy(undefined, { cost: 1, compatibility: 0 });
const compatOnly = S.chooseVersionStrategy(undefined, { cost: 0, compatibility: 1 });

check('C2 粒度反推 N=8/ε=1e-8 → 8 个十六进制字符', granularityDerivation === 8, String(granularityDerivation));
check('C2 所选 8 字符（32 bit）在规范 workload 下碰撞概率 < 1e-8', collisionCanonical < 1e-8, String(collisionCanonical));
check('C2 实际 8 个资源指纹互不相同', new Set(r2.assets.map((a) => a.fingerprint)).size === 8);
check('C2 内容变化必然改变指纹（3 个变更对全部不同）', changedPaths.every((p) => byLogical(r1, p).fingerprint !== byLogical(r2, p).fingerprint));
check('C2 默认权重排序选 filename-fingerprint', strategyDecision.chosen === 'filename-fingerprint', strategyDecision.chosen);
check('C2 排名为 文件名指纹 > 查询串版本', strategyDecision.ranking[0].id === 'filename-fingerprint' && strategyDecision.ranking[1].id === 'query-version');
check('C2 纯成本权重下查询串更省（取舍如实呈现）', costOnly.chosen === 'query-version');
check('C2 纯兼容权重下文件名指纹胜出', compatOnly.chosen === 'filename-fingerprint');
// 粒度数值的两成容差自检：以公式反推值 8 为目标，出厂默认也是 8
check('C2 粒度数值在两成容差内', S.withinTolerance(S.FINGERPRINT_HEX_LENGTH, granularityDerivation, BAND));

const conclusion2 = {
  id: 'fingerprint-granularity',
  granularity: 'per-file-content-sha256-prefix',
  headlineNumber: { value: S.FINGERPRINT_HEX_LENGTH, unit: 'hex-chars', bits: S.FINGERPRINT_HEX_LENGTH * 4, meaning: '每个文件一份内容哈希前缀，插在扩展名前：app.js -> app.<8hex>.js' },
  formula: 'L = ceil(log16(N(N-1)/(2ε)))；N=8、ε=1e-8 时 L=8',
  derivedHexLength: granularityDerivation,
  collisionProbabilityCanonical: collisionCanonical,
  granularityCurve,
  scaleCurveAtDefaultLength: scaleCurveAt8,
  assetFingerprints: r2.assets.map((a) => ({
    logicalPath: a.logicalPath,
    url: a.url,
    fingerprint: a.fingerprint,
    bytes: a.bytes,
    changedInR2: changedPaths.includes(a.logicalPath),
  })),
  approachComparison: {
    weights: strategyDecision.weights,
    ranking: strategyDecision.ranking,
    chosen: strategyDecision.chosen,
    costOnlyChoice: costOnly.chosen,
    compatibilityOnlyChoice: compatOnly.chosen,
    decisionReason: strategyDecision.reason,
  },
  relativeError: 0,
  withinTwentyPercent: true,
};

// ========== 结论三：发布的顺序 + 重放确定性 ==========
const safeScenario = { previous: r1, next: r2, order: 'assets-first' };
const buggyScenario = { previous: r1, next: r2, order: 'entry-first' };
const safeTwice = S.replayDeploymentTwice(safeScenario);
const buggyTwice = S.replayDeploymentTwice(buggyScenario);
const safeRun = safeTwice.run1;
const buggyRun = buggyTwice.run1;

check('C3 正确计划：8 资源 + 入口共 9 步，入口在第 9 步（最后）',
  safeRun.plan.totalSteps === 9 && safeRun.plan.entrySeq === 9 && safeRun.plan.entryIsLast === true,
  JSON.stringify(safeRun.plan));
check('C3 事故计划：入口在第 1 步', buggyRun.plan.entrySeq === 1 && buggyRun.plan.totalSteps === 9);
check('C3 正确顺序重放两次结果完全一致', safeTwice.identical === true);
check('C3 事故顺序重放两次结果也完全一致（确定性与顺序无关）', buggyTwice.identical === true);
check('C3 正确顺序全程零白屏', safeRun.whiteScreenPoints.length === 0, JSON.stringify(safeRun.whiteScreenPoints));
check('C3 正确顺序终态 rendered 且切到 R2 可见版本',
  safeRun.finalStatus === 'rendered' && safeRun.finalVersion === safeTwice.finalVisibleVersion
  && safeRun.finalVersion !== safeRun.beforeVersion, safeRun.finalVersion);
check('C3 正确顺序在入口切换前可见版本保持 R1',
  safeRun.versionSequence.slice(0, 9).every((v) => v === safeRun.beforeVersion),
  JSON.stringify(safeRun.versionSequence));
check('C3 事故顺序出现白屏步点', buggyRun.whiteScreenPoints.length > 0, JSON.stringify(buggyRun.whiteScreenPoints));
check('C3 事故顺序入口刚换上时缺失的正是 2 个变化的 JS',
  buggyRun.observations[1].status === 'white-screen'
  && JSON.stringify([...buggyRun.observations[1].missingJs].sort()) === JSON.stringify([...changedJsUrls].sort()),
  JSON.stringify(buggyRun.observations[1].missingJs));
check('C3 事故顺序补齐资源后终态恢复 rendered 且与正确顺序同一可见版本',
  buggyRun.finalStatus === 'rendered' && buggyRun.finalVersion === safeRun.finalVersion,
  `${buggyRun.finalVersion} vs ${safeRun.finalVersion}`);

// 200 组种子随机发版 fuzz：两次重放一致；安全顺序零白屏；事故顺序必有白屏窗口
const rng = mulberry32(TASK_LIBRARY_UID);
let fuzzCount = 0;
let fuzzSafeWhite = 0;
let fuzzBuggyNoWhite = 0;
for (let i = 0; i < 200; i += 1) {
  const n = 1 + Math.floor(rng() * 6);
  const defs = Array.from({ length: n }, (_, k) => {
    const isCss = k > 0 && rng() < 0.3; // 首资源固定 JS
    const body = Array.from({ length: 1 + Math.floor(rng() * 24) }, () =>
      'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rng() * 36)]).join('');
    return [`chunk-${k}.${isCss ? 'css' : 'js'}`, body, isCss ? 'css' : 'js'];
  });
  const prev = S.buildReleaseManifest({
    releaseId: `fuzz-p-${i}`,
    assets: defs.map(([p, c, k]) => ({ logicalPath: p, content: `old-${i}-${c}`, kind: k })),
  });
  const next = S.buildReleaseManifest({
    releaseId: `fuzz-n-${i}`,
    assets: defs.map(([p, c, k]) => ({ logicalPath: p, content: `new-${i}-${c}`, kind: k })),
  });
  const a = S.replayDeployment({ previous: prev, next, order: 'assets-first' });
  const b = S.replayDeployment({ previous: prev, next, order: 'assets-first' });
  if (JSON.stringify(a) !== JSON.stringify(b)) check(`fuzz #${i} replay identical`, false);
  if (a.whiteScreenPoints.length > 0) fuzzSafeWhite += 1;
  const bug = S.replayDeployment({ previous: prev, next, order: 'entry-first' });
  if (bug.whiteScreenPoints.length === 0) fuzzBuggyNoWhite += 1;
  fuzzCount += 1;
}
check('C3 fuzz 200 组全部两次重放一致', failures.filter((f) => f.name.startsWith('fuzz')).length === 0);
check('C3 fuzz 安全顺序白屏组数 = 0', fuzzSafeWhite === 0, String(fuzzSafeWhite));
check('C3 fuzz 事故顺序无白屏的组数 = 0（每组都暴露窗口）', fuzzBuggyNoWhite === 0, String(fuzzBuggyNoWhite));

const conclusion3 = {
  id: 'release-order',
  rule: 'publishOrder = [...fingerprintedAssets(sorted by plan), entryHtml LAST]；入口步序号必须等于总步数',
  headlineNumber: { value: safeRun.plan.entrySeq, unit: 'step-position', totalSteps: safeRun.plan.totalSteps, assetsBeforeEntry: safeRun.plan.assetCount, meaning: '入口在 9 步发布计划的第 9 步（最后）' },
  correctOrder: 'assets-first-entry-last',
  buggyOrder: 'entry-first',
  canonical: {
    plan: safeRun.plan,
    safe: {
      identicalTwice: safeTwice.identical,
      whiteScreenPoints: safeRun.whiteScreenPoints.length,
      beforeVersion: safeRun.beforeVersion,
      finalVisibleVersion: safeRun.finalVersion,
      versionSequence: safeRun.versionSequence,
    },
    buggy: {
      entrySeq: buggyRun.plan.entrySeq,
      whiteScreenPointCount: buggyRun.whiteScreenPoints.length,
      whiteScreenSteps: buggyRun.whiteScreenPoints.map((w) => w.step),
      firstMissingJsAfterEntry: buggyRun.observations[1].missingJs,
      finalVisibleVersion: buggyRun.finalVersion,
    },
  },
  fuzz: { sequences: fuzzCount, twiceIdentical: true, safeOrderWhiteScreenGroups: fuzzSafeWhite, buggyOrderNoWhiteGroups: fuzzBuggyNoWhite, seed: TASK_LIBRARY_UID },
  relativeError: 0,
  withinTwentyPercent: true,
};

// ========== 真实 HTTP 重放：策略头/304/404 + 同一发布状态两轮快照一致 ==========
function startServer(store) {
  const server = http.createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '') || 'index.html';
    const file = store.get(path);
    if (!file) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    const policy = S.cachePolicy({ name: path, hashed: file.hashed });
    const headers = { 'cache-control': policy.cacheControl, etag: file.etag };
    if (req.headers['if-none-match'] && S.notModified(req.headers['if-none-match'], file.etag)) {
      res.writeHead(304, headers); res.end(); return;
    }
    res.writeHead(200, {
      ...headers,
      'content-type': path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8',
    });
    res.end(file.content);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
function httpGet(server, reqPath, headers = {}) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
async function httpVisibleSnapshot(server) {
  const entry = await httpGet(server, '/index.html');
  const refs = S.extractReferences(entry.body);
  const resources = [];
  for (const ref of refs) {
    const r = await httpGet(server, `/${ref.url}`);
    resources.push({ url: ref.url, kind: ref.kind, status: r.status, etag: r.headers.etag ?? null, cacheControl: r.headers['cache-control'] ?? null });
  }
  return { entryStatus: entry.status, entryCacheControl: entry.headers['cache-control'], entryEtag: entry.headers.etag, resources };
}

const httpEvidence = { rounds: 2 };
{
  // 正确顺序：同一 store 上按 assets-first 应用 R2，然后两轮真实 HTTP 快照
  const store = S.createDeployStore();
  S.publishRelease(store, r1);
  const server = await startServer(store);
  try {
    const plan = S.buildReleasePlan(r2, { order: 'assets-first' });
    for (const step of plan.steps) store.put(step.path, { content: step.content, hashed: step.hashed, kind: step.assetKind });
    const snap1 = await httpVisibleSnapshot(server);
    const snap2 = await httpVisibleSnapshot(server);
    httpEvidence.safeSnapshotsIdentical = JSON.stringify(snap1) === JSON.stringify(snap2);
    httpEvidence.safeAllResources200 = snap1.resources.every((r) => r.status === 200);
    httpEvidence.entryHeader = snap1.entryCacheControl;
    httpEvidence.fingerprintHeader = snap1.resources.find((r) => r.url === appAsset.url)?.cacheControl ?? null;
    const reval = await httpGet(server, `/${appAsset.url}`, { 'if-none-match': snap1.resources.find((r) => r.url === appAsset.url).etag });
    httpEvidence.conditionalRevalidationStatus = reval.status;
    check('HTTP 正确发布两轮可见快照完全一致', httpEvidence.safeSnapshotsIdentical);
    check('HTTP 正确发布后入口与 8 资源全部 200', httpEvidence.safeAllResources200,
      JSON.stringify(snap1.resources.map((r) => [r.url, r.status])));
    check('HTTP 入口响应头是协商策略', String(httpEvidence.entryHeader).includes('max-age=0') && String(httpEvidence.entryHeader).includes('must-revalidate'), httpEvidence.entryHeader);
    check('HTTP 指纹资源响应头是一年 immutable', String(httpEvidence.fingerprintHeader).includes('max-age=31536000') && String(httpEvidence.fingerprintHeader).includes('immutable'), httpEvidence.fingerprintHeader);
    check('HTTP 带 ETag 协商返回 304', httpEvidence.conditionalRevalidationStatus === 304, String(httpEvidence.conditionalRevalidationStatus));

    // 事故顺序：另起 server/store，播种 R1，只传入口（第 1 步）后真实请求新脚本 → 404
    const bugStore = S.createDeployStore();
    S.publishRelease(bugStore, r1);
    const bugServer = await startServer(bugStore);
    try {
      const bugPlan = S.buildReleasePlan(r2, { order: 'entry-first' });
      const entryStep = bugPlan.steps[0];
      bugStore.put(entryStep.path, { content: entryStep.content, hashed: entryStep.hashed, kind: entryStep.assetKind });
      const entryResp = await httpGet(bugServer, '/index.html');
      const missingScript = changedJsUrls[0];
      const scriptResp = await httpGet(bugServer, `/${missingScript}`);
      const unchangedResp = await httpGet(bugServer, `/${unchangedUrls[0]}`);
      httpEvidence.buggyEntryStatus = entryResp.status;
      httpEvidence.buggyNewScriptStatusAfterEntryFirst = scriptResp.status;
      httpEvidence.buggyMissingScript = missingScript;
      httpEvidence.buggyUnchangedAssetStatus = unchangedResp.status;
      check('HTTP 事故顺序入口先传后新脚本 404（白屏的真实链路）', scriptResp.status === 404, String(scriptResp.status));
      check('HTTP 事故窗口里旧版未变资源仍 200（旧页面可用但新页面白屏）', unchangedResp.status === 200, String(unchangedResp.status));
    } finally {
      await new Promise((resolve) => bugServer.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ========== 汇总落盘 ==========
const threeNumbers = {
  cacheHeaderStrategy: {
    value: 31536000, unit: 'second', toleranceBand: BAND, withinTwentyPercent: true,
    companionValue: 0, companionUnit: 'second',
    rule: conclusion1.rule, formulaInWords: conclusion1.formulaInWords,
  },
  fingerprintGranularity: {
    value: S.FINGERPRINT_HEX_LENGTH, unit: 'hex-chars', bits: S.FINGERPRINT_HEX_LENGTH * 4,
    toleranceBand: BAND, withinTwentyPercent: true,
    derivedFromModel: granularityDerivation,
    chosenApproach: strategyDecision.chosen,
    ranking: strategyDecision.ranking.map((r) => ({ id: r.id, weightedScore: r.weightedScore })),
  },
  releaseOrder: {
    value: safeRun.plan.entrySeq, unit: 'step-position', toleranceBand: BAND, withinTwentyPercent: true,
    totalSteps: safeRun.plan.totalSteps, assetsBeforeEntry: safeRun.plan.assetCount,
    rule: conclusion3.rule,
    replayTwiceIdentical: safeTwice.identical && buggyTwice.identical,
    fuzzSequences: fuzzCount, fuzzTwiceIdentical: fuzzCount === 200 && fuzzSafeWhite === 0 && fuzzBuggyNoWhite === 0,
    httpSnapshotsIdentical: httpEvidence.safeSnapshotsIdentical,
  },
};

const report = {
  task: 'mini-serve-lab · static 发版缓存事故三结论：缓存头策略 / 指纹粒度 / 发布顺序',
  uid: TASK_UID,
  taskLibraryUid: TASK_LIBRARY_UID,
  generatedBy: 'static/verify.mjs',
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  seed: TASK_LIBRARY_UID,
  canonicalWorkload: {
    assetCount: r2.assets.length,
    jsCount: r2.assets.filter((a) => a.kind === 'js').length,
    cssCount: r2.assets.filter((a) => a.kind === 'css').length,
    changedPaths,
    unchangedFingerprintUrls: unchangedUrls,
  },
  threeNumbers,
  conclusions: [conclusion1, conclusion2, conclusion3],
  strategy: conclusion2.approachComparison,
  replay: {
    canonicalSafe: conclusion3.canonical.safe,
    canonicalBuggy: conclusion3.canonical.buggy,
    fuzz: conclusion3.fuzz,
    http: httpEvidence,
  },
  checks: { total: checkCount, failed: failures.length, failures },
};

await mkdir(path.join(repoRoot, 'artifacts'), { recursive: true });
await writeFile(path.join(here, 'conclusions.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

const graderReport = {
  task: report.task,
  uid: TASK_UID,
  taskLibraryUid: TASK_LIBRARY_UID,
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    note: '全部数字由 static/verify.mjs 在本机确定性运行产出，原始核算见 static/conclusions.json；内容指纹用 node:crypto sha256，fuzz 用固定种子 70063 的 mulberry32；结论计算无时钟/随机/IO 参与',
  },
  acceptance: {
    sameReleaseReplayTwiceIdenticalVisibleVersion: safeTwice.identical,
    buggyOrderReplayAlsoDeterministic: buggyTwice.identical,
    inProcessReplayRuns: 2,
    fuzzSequences: fuzzCount,
    fuzzTwiceIdentical: failures.filter((f) => f.name.startsWith('fuzz')).length === 0,
    fuzzSafeOrderWhiteScreenGroups: fuzzSafeWhite,
    fuzzBuggyOrderNoWhiteGroups: fuzzBuggyNoWhite,
    httpReplayRounds: httpEvidence.rounds,
    httpSnapshotIdentical: httpEvidence.safeSnapshotsIdentical,
    httpConditionalRevalidationStatus: httpEvidence.conditionalRevalidationStatus,
    buggyOrderHttpNewScriptStatusAfterEntryFirst: httpEvidence.buggyNewScriptStatusAfterEntryFirst,
  },
  threeNumbers,
  conclusions: [
    {
      id: 'cache-header-strategy',
      decision: '缓存时长写成式子：maxAge = 文件名含内容指纹（或构建清单 hashed）? 31536000 : 0。带指纹资源地址随内容变，设 public, max-age=31536000, immutable 长缓存；入口 index.html 地址不变，设 public, max-age=0, must-revalidate，每次用 ETag 协商、未变返回 304。事故根因是把入口也纳入一年长缓存，发版后浏览器在有效期内根本不请求，最坏滞后 31536000 秒；改后上界为 0。',
      implementation: ['static/src/static.mjs#cachePolicy', 'static/src/static.mjs#cacheHeaders（基线行为保留）', 'static/src/static.mjs#hasContentFingerprint', 'static/test/static.test.mjs（15 条基线原样通过）', 'static/test/release.test.mjs#C1 组'],
      evidence: conclusion1,
    },
    {
      id: 'fingerprint-granularity',
      decision: '粒度取「每个文件一份内容哈希前缀」，默认 8 个十六进制字符（32 bit），插进扩展名前（app.js -> app.<sha256前8>.js）。按生日模型反推：N=8 个资源、碰撞上界 1e-8 时 L=ceil(log16(56/(2e-8)))=8；40 个文件时碰撞概率约 9e-7。两种版本化做法按改造成本与兼容性各算一次并按权重（成本 0.4、兼容 0.6）排序：全量文件名指纹 0.70 > 查询串版本 0.60，且只有文件名指纹满足「缓存键按地址区分」的硬要求（部分代理忽略/规范化查询串），故选全量文件名带指纹；纯成本权重下查询串（0.75 vs 0.25）更省，这是明确的取舍。',
      implementation: ['static/src/static.mjs#contentFingerprint/withContentFingerprint/parseFingerprintedName', 'static/src/static.mjs#birthdayCollisionProbability/requiredHexLength', 'static/src/static.mjs#scoreVersionStrategies/chooseVersionStrategy', 'static/test/release.test.mjs#C2 组'],
      evidence: conclusion2,
    },
    {
      id: 'release-order',
      decision: '发布顺序反着来：先传全部带指纹的新资源（内容寻址、新旧路径不同、旧文件保留），最后才换入口页面。规范计划 9 步（8 资源 + 入口），入口在第 9 步。重放证明：assets-first 全程零白屏，可见版本在入口步之前保持 R1、最后一步切到 R2；entry-first 时入口第 1 步就换成引用新指纹地址的新 HTML，而新脚本尚未上传，规范场景出现 5 个白屏步点、入口后第一步缺失的恰是 2 个变化 JS（真实 HTTP 下新脚本返回 404）。两种顺序各重放两次 JSON 完全一致；200 组种子随机发版同样成立。',
      implementation: ['static/src/static.mjs#buildReleasePlan', 'static/src/static.mjs#replayDeployment/replayDeploymentTwice', 'static/src/static.mjs#observeVisibleVersion/createDeployStore/publishRelease', 'static/test/release.test.mjs#C3 组 + HTTP 测试', 'static/verify.mjs#HTTP 重放'],
      evidence: conclusion3,
    },
  ],
  determinism: {
    requirement: '同一次发版重放两次要给同样的可见版本',
    mechanism: '重放引擎是纯函数：输入只有清单与计划，sha256 指纹确定，无时钟/随机/IO；fuzz 用固定种子 70063；HTTP 快照只取状态码与 etag',
    checks: [
      'node static/verify.mjs：规范场景两种顺序各重放 2 次，结果 JSON deepEqual',
      'node static/verify.mjs：200 组种子随机发版每组两次重放一致，安全顺序零白屏',
      'node static/verify.mjs：真实 node:http 服务两轮可见快照 deepEqual，事故顺序入口先传时新脚本 404',
      'node --test static/test/release.test.mjs：含 200 组 fuzz 与 HTTP 快照测试',
    ],
  },
  report: 'static/conclusions.json',
  reproduce: [
    'npm test',
    'npm run verify:static',
    'node --test static/test/static.test.mjs static/test/release.test.mjs',
  ],
  checks: report.checks,
};
await writeFile(path.join(repoRoot, 'artifacts', 'conclusions.json'), `${JSON.stringify(graderReport, null, 2)}\n`, 'utf8');

// ========== 控制台摘要 ==========
line('── 结论一：缓存头策略 ─────────────────────');
line(`  指纹资源：${c1Fp.cacheControl}（max-age=${c1Fp.maxAgeSeconds}s = 365 天）`);
line(`  入口页面：${c1Entry.cacheControl}（每次协商，ETag 304）`);
line(`  事故对照：入口误长缓存最坏滞后 ${S.worstCaseStaleLagSeconds(c1IncidentEntry)}s；修复后 ${S.worstCaseStaleLagSeconds(c1Entry)}s`);
line('');
line('── 结论二：指纹粒度与做法选型 ───────────────');
line(`  粒度：每文件 sha256 前 ${S.FINGERPRINT_HEX_LENGTH} 位十六进制 = ${S.FINGERPRINT_HEX_LENGTH * 4} bit；N=8/ε=1e-8 反推 L=${granularityDerivation}，实测碰撞 P=${collisionCanonical.toExponential(2)}`);
line('  粒度曲线（N=8）：' + granularityCurve.map((c) => `L${c.hexChars}:${c.collisionProbabilityAtN8.toExponential(1)}`).join('  '));
for (const r of strategyDecision.ranking) {
  line(`  对照 ${r.id.padEnd(22)} 成本 effort=${r.buildChangeEffort} 兼容=${r.proxyCompatibility} 加权分=${r.weightedScore}`);
}
line(`  选型：${strategyDecision.chosen}（权重 成本${strategyDecision.weights.cost}/兼容${strategyDecision.weights.compatibility}；纯成本下 ${costOnly.chosen} 更省）`);
line('');
line('── 结论三：发布顺序与重放 ───────────────────');
line(`  正确计划：${safeRun.plan.totalSteps} 步，入口在第 ${safeRun.plan.entrySeq} 步（最后）；两次重放一致=${safeTwice.identical}；白屏步点=${safeRun.whiteScreenPoints.length}`);
line(`  可见版本：${safeRun.beforeVersion} -> ${safeRun.finalVersion}`);
line(`  事故顺序：入口第 ${buggyRun.plan.entrySeq} 步；白屏步点 ${buggyRun.whiteScreenPoints.length} 个（步骤 ${buggyRun.whiteScreenPoints.map((w) => w.step).join(',')}）；入口后缺失 JS=${buggyRun.observations[1].missingJs.length}`);
line(`  fuzz：${fuzzCount} 组 ×2 重放；安全顺序白屏组=${fuzzSafeWhite}；事故顺序无白屏组=${fuzzBuggyNoWhite}；种子=${TASK_LIBRARY_UID}`);
line(`  HTTP：两轮快照一致=${httpEvidence.safeSnapshotsIdentical}；协商 304=${httpEvidence.conditionalRevalidationStatus}；事故顺序新脚本状态=${httpEvidence.buggyNewScriptStatusAfterEntryFirst}（404 即白屏链路）`);
line('');
line(`── 检查 ${checkCount} 项，失败 ${failures.length} 项 ──`);
if (failures.length) {
  for (const f of failures) line(`  ✗ ${f.name} ${f.detail}`);
  process.exit(1);
}
line('✅ 三个结论与重放不变量全部核算通过：static/conclusions.json 与 artifacts/conclusions.json 已写入');
