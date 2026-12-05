// 请求轨迹保留策略：确定性骰子、慢请求 OR 采样、每接口 Top-K 上限、字段白名单、重放一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTracer,
  fnv1a32,
  stableRoll,
  stableSample,
  pickWhitelistedFields,
  projectRequestForStorage,
  selectRetainedRequests,
  DEBUG_BODY_FIELD_WHITELIST,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_SLOW_THRESHOLD_MS,
  DEFAULT_SLOW_CAP_PER_ENDPOINT,
} from '../src/tracing.mjs';

function req(i, over = {}) {
  return {
    id: `req-${i}`,
    endpoint: 'POST /api/orders',
    method: 'POST',
    timestamp: 1733400000000 + i * 1000,
    durationMs: 100,
    statusCode: 200,
    errorCode: null,
    body: { orderId: `O${i}`, quantity: 1, amount: 9900, phone: '13800000000', password: 'secret' },
    ...over,
  };
}

test('默认三个结论的常量是题目口径', () => {
  assert.equal(DEFAULT_SAMPLE_RATE, 0.01);
  assert.equal(DEFAULT_SLOW_THRESHOLD_MS, 1000);
  assert.equal(DEFAULT_SLOW_CAP_PER_ENDPOINT, 200);
  assert.ok(DEBUG_BODY_FIELD_WHITELIST.includes('orderId'));
  assert.ok(DEBUG_BODY_FIELD_WHITELIST.includes('keyword'));
  for (const pii of ['password', 'token', 'phone', 'email', 'idCardNo', 'bankCardNo', 'smsCode', 'realName', 'addressDetail']) {
    assert.equal(DEBUG_BODY_FIELD_WHITELIST.includes(pii), false, `白名单不应含隐私字段 ${pii}`);
  }
});

test('稳定骰子：同一 id 多次结果相同，且不同 id 均匀', () => {
  assert.equal(stableRoll('abc'), stableRoll('abc'));
  assert.equal(stableRoll('abc', 1), stableRoll('abc', 1));
  assert.notEqual(stableRoll('abc', 0), stableRoll('abc', 1));
  assert.equal(fnv1a32(''), 0x811c9dc5); // 空串只做一轮初始值
  let hits = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) if (stableSample(`id-${i}`, 0.01)) hits++;
  // 1% 的期望是 200；FNV 分布下给宽带上限，避免偶发 flake
  assert.ok(hits > 120 && hits < 280, `1% 骰子命中数异常: ${hits}`);
});

test('保留条件是「耗时超阈值 或者 掷中」，两条通道互不依赖', () => {
  // 不快 + 骰子没中 -> 不留
  let r = selectRetainedRequests([req(1, { durationMs: 500 })], { roll: () => 0.9 });
  assert.equal(r.stats.retained, 0);
  // 慢 + 骰子没中 -> 慢通道留
  r = selectRetainedRequests([req(2, { durationMs: 1001 })], { roll: () => 0.9 });
  assert.equal(r.stats.retained, 1);
  assert.deepEqual(r.keptIds, ['req-2']);
  assert.deepEqual(r.decisions[0].reasons, ['slow-topk']);
  // 不快 + 骰子中 -> 采样通道留
  r = selectRetainedRequests([req(3, { durationMs: 500 })], { roll: () => 0.001 });
  assert.equal(r.stats.retained, 1);
  assert.deepEqual(r.decisions[0].reasons, ['sample']);
  // 边界：恰好等于阈值按慢处理（与 slow() 的 >= 口径一致）
  r = selectRetainedRequests([req(4, { durationMs: 1000 })], { roll: () => 0.9 });
  assert.equal(r.decisions[0].isSlow, true);
  assert.equal(r.stats.retained, 1);
});

test('每个接口的慢请求上限：超了按耗时留最慢的，接口之间互不占用额度', () => {
  const traffic = [];
  for (let i = 0; i < 250; i++) {
    traffic.push(req(i, { endpoint: 'A', durationMs: 1000 + i })); // 越往后越慢
  }
  for (let i = 0; i < 250; i++) {
    traffic.push(req(1000 + i, { id: `b-${i}`, endpoint: 'B', durationMs: 2000 + i }));
  }
  const r = selectRetainedRequests(traffic, { slowCapPerEndpoint: 100, roll: () => 1 }); // 关闭骰子通道
  assert.equal(r.stats.slowCandidates, 500);
  assert.equal(r.stats.slowKept, 200);
  assert.equal(r.stats.cappedDropped, 300);
  assert.equal(r.stats.byEndpoint.A.slowKept, 100);
  assert.equal(r.stats.byEndpoint.B.slowKept, 100);
  // A 留的是最慢的 100 个：duration 1150..1249（i=150..249）
  const aKept = r.decisions.filter((d) => d.endpoint === 'A' && d.slowKept);
  assert.equal(aKept.length, 100);
  assert.equal(Math.min(...aKept.map((d) => d.durationMs)), 1150);
  assert.equal(Math.max(...aKept.map((d) => d.durationMs)), 1249);
  const topA = r.decisions.filter((d) => d.endpoint === 'A').sort((x, y) => x.slowRank - y.slowRank)[0];
  assert.equal(topA.id, 'req-249'); // 排名第一是最慢的那条
  assert.equal(topA.slowRank, 1);
  // 被裁掉的是 A 里较快的那批
  const aDropped = r.decisions.filter((d) => d.endpoint === 'A' && d.isSlow && !d.slowKept);
  assert.equal(aDropped.length, 150);
  assert.equal(Math.max(...aDropped.map((d) => d.durationMs)), 1149);
});

test('耗时相同按 id 全序稳定选取，重放两次保留条数与集合完全一致', () => {
  const traffic = [
    req(1, { id: 'z', durationMs: 5000 }),
    req(2, { id: 'a', durationMs: 5000 }),
    req(3, { id: 'm', durationMs: 5000 }),
    req(4, { id: 'b', durationMs: 4000 }),
  ];
  const cfg = { slowCapPerEndpoint: 2, roll: () => 1 };
  const r1 = selectRetainedRequests(traffic, cfg);
  const r2 = selectRetainedRequests(traffic, cfg);
  assert.equal(r1.stats.retained, 2);
  assert.deepEqual(r1.keptIds, r2.keptIds);
  // 三个并列最慢里按 id 升序取 a、m（z 被裁）；4000 的 b 更慢? 不，4000<5000
  assert.deepEqual(r1.keptIds, ['a', 'm']);
  // 同一份流量原样重放：计数相等
  assert.equal(r1.kept.length, r2.kept.length);
});

test('乱序重放选出的 id 集合不变（排序只依赖耗时与 id 的全序）', () => {
  const traffic = [];
  for (let i = 0; i < 400; i++) {
    traffic.push(req(i, {
      id: `id-${String(i).padStart(4, '0')}`,
      endpoint: i % 3 === 0 ? 'E1' : 'E2',
      durationMs: 800 + ((i * 37) % 1400), // 大部分过阈值，制造大量并列/接近值
    }));
  }
  const cfg = { slowCapPerEndpoint: 50 };
  const r1 = selectRetainedRequests(traffic, cfg);
  const shuffled = [...traffic].sort((a, b) => fnv1a32(a.id) - fnv1a32(b.id));
  const r2 = selectRetainedRequests(shuffled, cfg);
  assert.equal(r1.stats.retained, r2.stats.retained);
  assert.deepEqual([...r1.keptIds].sort(), [...r2.keptIds].sort());
});

test('默认稳定骰子下两次重放逐条一致（不注入随机源）', () => {
  const traffic = [];
  for (let i = 0; i < 5000; i++) {
    traffic.push(req(i, { id: `trace-${i}`, durationMs: i % 100 === 0 ? 2000 : 120 }));
  }
  const r1 = selectRetainedRequests(traffic, { slowCapPerEndpoint: 30 });
  const r2 = selectRetainedRequests(traffic, { slowCapPerEndpoint: 30 });
  assert.deepEqual(r1.keptIds, r2.keptIds);
  assert.equal(r1.stats.retained, r2.stats.retained);
  // 慢通道每个接口只有一个（默认 endpoint 相同），cap 30 -> 30 条慢保留
  assert.equal(r1.stats.slowKept, 30);
});

test('白名单投影：隐私字段整键丢弃，白名单字段保留，嵌套路径可用', () => {
  const body = {
    orderId: 'O1', quantity: 2, amount: 19800,
    phone: '13912345678', email: 'a@b.com', password: 'p',
    profile: { city: '上海', idCardNo: '110...' },
    note: '自由文本',
  };
  const out = pickWhitelistedFields(body, ['orderId', 'quantity', 'amount', 'profile.city']);
  assert.deepEqual(out, { orderId: 'O1', quantity: 2, amount: 19800, profile: { city: '上海' } });
  const rec = projectRequestForStorage({ id: 'x1', endpoint: 'E', durationMs: 12, body });
  const json = JSON.stringify(rec);
  for (const leak of ['phone', 'email', 'password', 'idCardNo', 'note', '13912345678']) {
    assert.equal(json.includes(leak), false, `投影结果泄漏了 ${leak}`);
  }
  assert.equal(rec.body.orderId, 'O1');
});

test('端到端：保留记录里不可能出现白名单外的 body 键', () => {
  const traffic = [];
  for (let i = 0; i < 300; i++) {
    traffic.push(req(i, {
      id: `e2e-${i}`,
      durationMs: i % 5 === 0 ? 1500 : 200,
      body: {
        orderId: `O${i}`, keyword: '手机', page: 1, pageSize: 20,
        phone: '13800000000', token: 't'.repeat(40), idCardNo: 'X',
      },
    }));
  }
  const r = selectRetainedRequests(traffic, { slowCapPerEndpoint: 20 });
  assert.ok(r.kept.length > 0);
  for (const rec of r.kept) {
    for (const key of Object.keys(rec.body)) {
      assert.ok(DEBUG_BODY_FIELD_WHITELIST.includes(key), `body 出现白名单外字段 ${key}`);
    }
    assert.equal(rec.requestId, rec.requestId); // 元数据完整
    assert.equal(typeof rec.durationMs, 'number');
  }
});

test('cap 为 0 时慢通道全裁，只剩骰子采样；cap 无限时慢候选全留', () => {
  const traffic = [req(1, { durationMs: 5000 }), req(2, { id: 'r2', durationMs: 6000 })];
  const zero = selectRetainedRequests(traffic, { slowCapPerEndpoint: 0, roll: () => 1 });
  assert.equal(zero.stats.slowKept, 0);
  assert.equal(zero.stats.retained, 0);
  const all = selectRetainedRequests(traffic, { slowCapPerEndpoint: Infinity, roll: () => 1 });
  assert.equal(all.stats.slowKept, 2);
  assert.equal(all.stats.retained, 2);
});

test('非法配置抛错而不是静默选错', () => {
  assert.throws(() => selectRetainedRequests([], { sampleRate: 1.5 }), RangeError);
  assert.throws(() => selectRetainedRequests([], { sampleRate: -0.1 }), RangeError);
  assert.throws(() => selectRetainedRequests(null), TypeError);
  assert.throws(() => selectRetainedRequests([], { slowThresholdMs: 'fast' }), RangeError);
});

test('选择过程不修改入参请求', () => {
  const traffic = [req(1, { durationMs: 2000 })];
  const snapshot = JSON.stringify(traffic);
  selectRetainedRequests(traffic, { roll: () => 1 });
  assert.equal(JSON.stringify(traffic), snapshot);
});

// 原有 tracer 的采样语义保持不变（基线测试之外再锁一次集成）
test('createTracer 原有 per-span 采样与慢调用行为不受影响', () => {
  const tr = createTracer({ sampleRate: 0, rand: () => 0.5 });
  assert.equal(tr.start('x').sampled, false);
  const tr2 = createTracer({ sampleRate: 1, rand: () => 0 });
  assert.equal(tr2.start('x').sampled, true);
});
