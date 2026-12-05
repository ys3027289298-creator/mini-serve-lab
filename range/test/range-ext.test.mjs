
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRangeHeader, planResponse, responseLength, multipartBody, bodyLengthOfMultipart,
  plan, resumeOffset, continuity, verifyBeforeAppend, verifyFinal, snapshotKey,
  cacheKey, cachePolicy, createRangeCache, respond, chunkSize, sliceRange,
} from '../src/range.mjs';

const DATA = Buffer.from('0123456789abcdefghij'.repeat(50)); // 1000 字节
const size = DATA.length;
const readSlice = (s, e) => DATA.subarray(s, e + 1);
const etag = '"v1"';

// ---------- 区间解析 ----------

test('解析完整区间', () => {
  const r = parseRangeHeader('bytes=0-9', 100);
  assert.deepEqual(r.ranges, [{ start: 0, end: 9 }]);
});
test('只给起点到末尾', () => {
  assert.deepEqual(parseRangeHeader('bytes=90-', 100).ranges, [{ start: 90, end: 99 }]);
});
test('后缀区间取最后 N 字节', () => {
  assert.deepEqual(parseRangeHeader('bytes=-10', 100).ranges, [{ start: 90, end: 99, suffix: true }]);
});
test('结尾越界被夹到总长', () => {
  assert.deepEqual(parseRangeHeader('bytes=50-200', 100).ranges, [{ start: 50, end: 99 }]);
});
test('起点越界不可满足', () => {
  assert.equal(parseRangeHeader('bytes=200-', 100).unsatisfiable, true);
});
test('非法单位返回 null（按全量处理）', () => {
  assert.equal(parseRangeHeader('items=0-9', 100), null);
});
test('缺 Range 头返回 null', () => {
  assert.equal(parseRangeHeader(null, 100), null);
});
test('多段解析', () => {
  assert.equal(parseRangeHeader('bytes=0-9, 20-29', 100).ranges.length, 2);
});
test('容忍空白与非法项', () => {
  const r = parseRangeHeader('bytes= 0-9 , xx, 20-29', 100);
  assert.equal(r.ranges.length, 2);
});
test('后缀 0 字节不可满足', () => {
  assert.equal(parseRangeHeader('bytes=-0', 100).unsatisfiable, true);
});
test('反向区间丢弃', () => {
  const r = parseRangeHeader('bytes=50-10, 0-9', 100);
  assert.equal(r.ranges.length, 1);
});

// ---------- 响应形态（客户端是否支持多段） ----------

test('单段总是 206 单段响应', () => {
  const p = planResponse([{ start: 0, end: 9 }], {});
  assert.equal(p.kind, 'single');
});
test('多段且客户端不支持时只发第一段', () => {
  const p = planResponse([{ start: 0, end: 9 }, { start: 20, end: 29 }], { allowMultipart: false });
  assert.equal(p.kind, 'single');
  assert.equal(p.range.start, 0);
});
test('多段且客户端支持时发 multipart', () => {
  const p = planResponse([{ start: 0, end: 9 }, { start: 20, end: 29 }], { allowMultipart: true });
  assert.equal(p.kind, 'multipart');
});
test('超出 maxParts 退回第一段', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ start: i * 10, end: i * 10 + 9 }));
  assert.equal(planResponse(many, { allowMultipart: true, maxParts: 3 }).kind, 'single');
});
test('空区间按全量', () => {
  assert.equal(planResponse([], {}).kind, 'full');
});

// ---------- 不变量：响应体长度 == 请求区间长度 ----------

test('单段响应体长度等于区间长度', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: 'bytes=100-199', readSlice });
  assert.equal(r.status, 206);
  assert.equal(r.body.length, 100);
  assert.equal(Number(r.headers['Content-Length']), 100);
  assert.equal(r.headers['Content-Range'], `bytes 100-199/${size}`);
});
test('尾部截止到总长', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: `bytes=990-`, readSlice });
  assert.equal(r.body.length, size - 990);
  assert.equal(Number(r.headers['Content-Length']), size - 990);
});
test('后缀区间长度等于 N', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: 'bytes=-100', readSlice });
  assert.equal(r.body.length, 100);
});
test('整份响应长度等于资源长度', () => {
  const r = respond({ size, totalEtag: etag, readSlice });
  assert.equal(r.status, 200);
  assert.equal(Number(r.headers['Content-Length']), size);
});
test('不可满足返回 416 且长度 0', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: `bytes=${size}-${size + 5}`, readSlice });
  assert.equal(r.status, 416);
  assert.equal(r.headers['Content-Range'], `bytes */${size}`);
  assert.equal(r.headers['Content-Length'], '0');
});
test('多段 multipart 的 Content-Length 与实际相等', () => {
  const ranges = [{ start: 0, end: 9 }, { start: 20, end: 49 }];
  const r = respond({ size, totalEtag: etag, rangeHeader: 'bytes=0-9,20-49', allowMultipart: true, boundary: 'X', readSlice });
  assert.equal(r.status, 206);
  assert.ok(r.headers['Content-Type'].startsWith('multipart/byteranges'));
  assert.equal(Number(r.headers['Content-Length']), r.body.length);
});
test('解析长度函数与拼出的体一致', () => {
  const ranges = [{ start: 0, end: 9 }, { start: 20, end: 49 }];
  assert.equal(bodyLengthOfMultipart(ranges, size, 'X'), multipartBody(ranges, size, 'X', { getSlice: readSlice }).length);
});
test('单段路由不支持多段时忽略后续区间', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: 'bytes=0-9,20-29', allowMultipart: false, readSlice });
  assert.equal(r.headers['Content-Range'], `bytes 0-9/${size}`);
  assert.equal(r.body.length, 10);
});

// ---------- If-Range 与版本 ----------

test('If-Range 匹配才发分段', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: 'bytes=0-9', ifRange: '"v1"', readSlice });
  assert.equal(r.status, 206);
});
test('If-Range 不匹配回整份', () => {
  const r = respond({ size, totalEtag: etag, rangeHeader: 'bytes=0-9', ifRange: '"v0"', readSlice });
  assert.equal(r.status, 200);
  assert.equal(Number(r.headers['Content-Length']), size);
});

// ---------- 续传 ----------

test('续传从指定偏移', () => {
  assert.equal(resumeOffset('bytes=500-', 1000).offset, 500);
});
test('无范围头表示全量', () => {
  assert.equal(resumeOffset(null, 1000).full, true);
});
test('偏移已到结尾表示已下完', () => {
  assert.equal(resumeOffset('bytes=1000-', 1000).done, true);
});
test('偏移超过总长退回全量', () => {
  assert.equal(resumeOffset('bytes=2000-', 1000).reason, 'beyond_end');
});

// ---------- 完整性校验 ----------

test('连续片段完整', () => {
  const c = continuity([{ start: 0, end: 9 }, { start: 10, end: 19 }], 20);
  assert.equal(c.complete, true);
  assert.equal(c.received, 20);
});
test('空洞被查出', () => {
  const c = continuity([{ start: 0, end: 4 }, { start: 10, end: 19 }], 20);
  assert.equal(c.complete, false);
  assert.deepEqual(c.gaps, [{ start: 5, end: 9 }]);
});
test('缺尾部被查出', () => {
  const c = continuity([{ start: 0, end: 9 }], 20);
  assert.deepEqual(c.gaps, [{ start: 10, end: 19 }]);
});
test('乱序片段仍判定完整', () => {
  const c = continuity([{ start: 10, end: 19 }, { start: 0, end: 9 }], 20);
  assert.equal(c.complete, true);
});
test('追加一片后未齐继续', () => {
  const s = { size: 20, received: [{ start: 0, end: 9 }] };
  assert.equal(verifyBeforeAppend(s, { start: 20, end: 29 }).action, 'continue');
});
test('追加一片后齐了完成', () => {
  const s = { size: 20, received: [{ start: 0, end: 9 }] };
  assert.equal(verifyBeforeAppend(s, { start: 10, end: 19 }).action, 'complete');
});
test('最终校验发现空洞', () => {
  const s = { size: 20, received: [{ start: 0, end: 9 }, { start: 15, end: 19 }], integrity: 'h' };
  assert.equal(verifyFinal(s, 'h').reason, 'gaps');
});
test('最终校验内容标识不符', () => {
  const s = { size: 20, received: [{ start: 0, end: 19 }], integrity: 'h1' };
  assert.equal(verifyFinal(s, 'h2').reason, 'integrity');
});
test('最终校验通过', () => {
  const s = { size: 20, received: [{ start: 0, end: 19 }], integrity: 'h' };
  assert.equal(verifyFinal(s, 'h').ok, true);
});

// ---------- 缓存区分 ----------

test('不同区间是不同键', () => {
  assert.notEqual(cacheKey('/f', { start: 0, end: 9 }, 'v1'), cacheKey('/f', { start: 10, end: 19 }, 'v1'));
});
test('整份与分段是不同键', () => {
  assert.notEqual(cacheKey('/f', null, 'v1'), cacheKey('/f', { start: 0, end: 9 }, 'v1'));
});
test('资源版本进键', () => {
  assert.notEqual(cacheKey('/f', { start: 0, end: 9 }, 'v1'), cacheKey('/f', { start: 0, end: 9 }, 'v2'));
});
test('缓存不会把一段当整份', () => {
  const c = createRangeCache();
  c.put('/f', { start: 0, end: 99 }, 'v1', Buffer.from('head'), 1000);
  assert.equal(c.hit('/f', null, 'v1'), null);
  assert.equal(c.hit('/f', { start: 0, end: 99 }, 'v1').toString(), 'head');
});
test('绕过模式不读不写', () => {
  const c = createRangeCache({ bypass: true });
  assert.equal(c.put('/f', null, 'v1', Buffer.from('x'), 1), false);
  assert.equal(c.hit('/f', null, 'v1'), null);
});
test('新版本让旧条目失效', () => {
  const c = createRangeCache();
  c.put('/f', { start: 0, end: 9 }, 'v1', Buffer.from('old'), 1000);
  c.invalidate('/f', 'v1');
  assert.equal(c.hit('/f', { start: 0, end: 9 }, 'v1'), null);
});
test('LRU 淘汰旧条目', () => {
  const c = createRangeCache({ maxEntries: 2 });
  const mk = (i) => ({ start: i, end: i });
  c.put('/f', mk(0), 'v', Buffer.from('a'), 10);
  c.put('/f', mk(1), 'v', Buffer.from('b'), 10);
  c.hit('/f', mk(0), 'v');
  c.put('/f', mk(2), 'v', Buffer.from('c'), 10);
  assert.equal(c.hit('/f', mk(1), 'v'), null); // 最久未用被淘汰
  assert.equal(c.hit('/f', mk(0), 'v').toString(), 'a');
});
test('策略 bypass 明确', () => {
  const p = cachePolicy({ mode: 'bypass' });
  assert.equal(p.lookup(), null);
});

// ---------- 重复下载结果一致 ----------

test('同一份文件重下两次结果一致', () => {
  const a = respond({ size, totalEtag: etag, rangeHeader: 'bytes=0-499', readSlice });
  const b = respond({ size, totalEtag: '"v1"', rangeHeader: 'bytes=0-499', readSlice });
  assert.deepEqual(a.headers, b.headers);
  assert.deepEqual(a.body, b.body);
});
test('快照键只依赖内容标识', () => {
  assert.equal(snapshotKey('"a"', 10), snapshotKey('"a"', 10));
  assert.notEqual(snapshotKey('"a"', 10), snapshotKey('"b"', 10));
});
test('分块大小纯函数', () => {
  assert.equal(chunkSize(1600000), chunkSize(1600000));
});
test('plan 合并相接与重叠', () => {
  assert.deepEqual(plan([{ start: 0, end: 9 }, { start: 10, end: 19 }], 100), [{ start: 0, end: 19 }]);
  assert.deepEqual(plan([{ start: 0, end: 10 }, { start: 20, end: 29 }], 100).length, 2);
});

// ---------- 端到端：弱网中断后从断点续，结果与源文件一致 ----------

test('弱网中断后续传能拼出完整文件', () => {
  // 明确模拟一次中断：先收 390 字节，断线，再带 bytes=390- 续传
  const cut = 390;
  const state = { size, received: [{ start: 0, end: cut - 1 }] };
  const rest = respond({ size, totalEtag: etag, rangeHeader: `bytes=${cut}-`, readSlice });
  state.received.push({ start: cut, end: cut + rest.body.length - 1 });
  const c = continuity(state.received, size);
  assert.equal(c.complete, true);
  assert.equal(c.received, size);
  const assembled = Buffer.concat([DATA.subarray(0, cut), rest.body]);
  assert.deepEqual(assembled, DATA); // 续传结果与源文件逐字节相同
});
test('中断点落在任意位置都能续', () => {
  for (const cut of [1, 77, 333, 512, 999]) {
    const state = { size, received: [{ start: 0, end: cut - 1 }] };
    const rest = respond({ size, totalEtag: etag, rangeHeader: `bytes=${cut}-`, readSlice });
    state.received.push({ start: cut, end: cut + rest.body.length - 1 });
    assert.equal(continuity(state.received, size).complete, true, `cut=${cut}`);
  }
});
test('续传缺失一段会被连续性和最终校验同时抓住', () => {
  // 恶意/故障场景：第二片丢了中间 50 字节，却谎报进度
  const state = {
    size,
    received: [{ start: 0, end: 99 }, { start: 150, end: 299 }],
    integrity: etag,
  };
  const c = continuity(state.received, size);
  assert.equal(c.complete, false);
  assert.deepEqual(c.gaps[0], { start: 100, end: 149 }); // 中间缺一块，后面也还没下
  assert.equal(verifyFinal(state, etag).reason, 'gaps');
});
test('两次完整重下结果相同', () => {
  const runs = [];
  for (let n = 0; n < 2; n++) {
    const parts = [];
    for (let off = 0; off < size; off += 100) {
      const end = Math.min(off + 99, size - 1);
      const r = respond({ size, totalEtag: etag, rangeHeader: `bytes=${off}-${end}`, readSlice });
      parts.push(r.body);
    }
    runs.push(Buffer.concat(parts));
  }
  assert.deepEqual(runs[0], runs[1]);
  assert.deepEqual(runs[0], DATA);
});
test('缓存被未授权地当成整份时不会污染', () => {
  // 先到用户请求了开头 100 字节：缓存里只应有这一段
  const c = createRangeCache();
  c.put('/f', { start: 0, end: 99 }, '"e"', DATA.subarray(0, 100), size);
  // 后续用户请求整份 / 其它段，都不应命中原先那段
  assert.equal(c.hit('/f', null, '"e"'), null);
  assert.equal(c.hit('/f', { start: 100, end: 199 }, '"e"'), null);
  // 同一段的用户命中同一段
  assert.deepEqual(c.hit('/f', { start: 0, end: 99 }, '"e"'), DATA.subarray(0, 100));
});
