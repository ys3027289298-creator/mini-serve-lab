
// 场景级自检：同一串混合来源请求的逐条判定、两次以上重放一致性、
// 三个结论的数值口径，以及真实 HTTP 重放。与 csrf/verify.mjs 共用 src/scenario.mjs。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeScenario, runHttpReplay, buildStream } from '../src/scenario.mjs';

const analysis = analyzeScenario();

test('混合流共 25 条，覆盖读方法/同源表单/跨站攻击/回调/前缀内部接口/老客户端', () => {
  assert.equal(buildStream().length, 25);
  const groups = new Set(buildStream().map((c) => c.group));
  for (const g of ['read', 'same-site-form', 'cross-site-attack', 'payment-callback', 'shared-prefix-internal', 'legacy-no-origin']) {
    assert.ok(groups.has(g), `缺少分组 ${g}`);
  }
});

test('每条请求的决策码与手写期望一致（独立预言机）', () => {
  assert.equal(analysis.allCasesPass, true, JSON.stringify(analysis.failures, null, 2));
  for (const c of analysis.perCase) {
    assert.ok(c.ok, `${c.id} 期望 ${c.expected} 实际 ${c.got}`);
  }
});

test('同一串请求纯函数重放三轮给出完全相同的放行序列', () => {
  assert.equal(analysis.replay.runs, 3);
  assert.equal(analysis.replay.identical, true);
  const [a, b, c] = analysis.replay.sequences;
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
  // 放行结果序列（布尔）逐位一致
  assert.deepEqual(a.map((r) => r.allow), b.map((r) => r.allow));
});

test('更换 User-Agent（含伪装浏览器）不改变任何决策', () => {
  assert.equal(analysis.uaInvariant, true);
  assert.ok(analysis.conclusions.c1RoutingBasis.uaPairsAllSame);
});

test('结论 1：分流依据是请求发起方类型，符合率 100%', () => {
  const c1 = analysis.conclusions.c1RoutingBasis;
  assert.equal(c1.basisCode, 1);
  assert.equal(c1.basisKey, 'initiator-source-type');
  assert.equal(c1.routeConformancePct, 100);
  assert.equal(c1.routedCorrect, c1.streamSize);
});

test('结论 2：精确完整路径白名单 precision/recall 100%，前缀口径误放共享前缀内部接口', () => {
  const c2 = analysis.conclusions.c2WhitelistPrecision;
  assert.equal(c2.fixedExact.precisionPct, 100);
  assert.equal(c2.fixedExact.recallPct, 100);
  assert.equal(c2.fixedExact.fp, 0);
  assert.ok(c2.incidentLegacyPrefix.falseAllowedPaths.includes('/pay/callback/internal/refund'));
  const pairInternal = c2.sharedPrefixPair[1];
  assert.equal(pairInternal.path, '/pay/callback/internal/refund');
  assert.equal(pairInternal.exact, false);
  assert.equal(pairInternal.legacyPrefix, true);
});

test('结论 3：缺失 Origin 的写请求按佐证规则全部判对，救回 3 个老客户端、0 误放', () => {
  const c3 = analysis.conclusions.c3MissingOrigin;
  assert.equal(c3.total, 6);
  assert.equal(c3.correctPct, 100);
  assert.equal(c3.rescuedWithCustomHeader, 3);
  assert.equal(c3.denied, 3);
  assert.equal(c3.falseRescues, 0);
  assert.equal(c3.falseBlocks, 0);
  const rescued = c3.cases.filter((r) => r.expectedAllow).map((r) => r.id).sort();
  assert.deepEqual(rescued, ['L01', 'L02', 'L03']);
});

test('令牌方案对照：攻击矩阵实测 + 排序选择同步令牌', () => {
  const s = analysis.conclusions.schemeComparison;
  assert.equal(s.chosen, 'synchronizer-token');
  assert.deepEqual(s.ranking, ['synchronizer-token', 'double-submit']);
  assert.equal(s.attackBlocks.synchronizer, 4);
  assert.equal(s.attackBlocks['double-submit'], 2);
});

test('真实 HTTP 守卫把同一串请求重放两轮，状态与判定逐案一致且与纯函数一致', async () => {
  const http = await runHttpReplay(buildStream(), { rounds: 2 });
  assert.equal(http.identical, true);
  assert.equal(http.matchesPure, true);
  assert.equal(http.roundsDetail.length, 2);
  assert.equal(http.roundsDetail[0].length, 25);
  // 回调成功用例真实 HTTP 200，被前缀白名单事故影响的内部接口在修复后 403
  const byId = Object.fromEntries(http.roundsDetail[0].map((r) => [r.id, r]));
  assert.equal(byId.C01.status, 200);
  assert.equal(byId.C01.code, 'ALLOW_SIGNATURE');
  assert.equal(byId.I01.status, 403);
  assert.equal(byId.I01.code, 'DENY_TOKEN_MISSING');
  assert.equal(byId.L01.status, 200);
  assert.equal(byId.A01.status, 403);
});
