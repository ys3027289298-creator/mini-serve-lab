
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Writable } from 'node:stream';
import {
  CONCLUSIONS,
  MAX_EXPORT_ROWS,
  BYTES_PER_ROW,
  CHUNK_BYTES,
  CHUNK_ROWS,
  DB_PAGE_ROWS,
  CANONICAL_ROW,
  CANONICAL_ROW_BYTES,
  EXPORT_COLUMNS,
  csvCell,
  serializeCsvRow,
  serializeCsvHeader,
  serializeCsv,
  measureRowBytes,
  createCanonicalRows,
  sha256Hex,
  fullAssemblyPeakBytes,
  naiveProcessRssBytes,
  streamingResidentBytes,
  memoryBloatRatio,
  chooseExportMode,
  createByteChunker,
  chunkBytesOf,
  createCancelToken,
  ExportCancelledError,
  createExportChunkSource,
  pumpToWritable,
  createAckedPipe,
  simulateClientDisconnect,
  buildExportResponseHeaders,
  createExportRequestHandler,
  normalizeHeaders,
  inspectStreamHeaders,
  decideGatewayForwarding,
  forwardThroughGateway,
  gatewayMemoryAtScale,
  implementationCost,
  approachMetrics,
  rankExportApproaches,
  chooseExportApproach,
} from '../src/export.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeoutMs = 3000, intervalMs = 10) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

// 分页取数工厂：rows 按 cursor/pageSize 切片，并统计页数
function pagedFetcher(rows, { pageDelayMs = 0, onPage = null } = {}) {
  let pages = 0;
  const fetchBatch = async (cursor, size) => {
    pages += 1;
    onPage?.(pages, cursor);
    if (pageDelayMs) await sleep(pageDelayMs);
    return rows.slice(cursor, cursor + size);
  };
  fetchBatch.getPages = () => pages;
  return fetchBatch;
}

// 收集 Writable：真实流，带 finish/drain 语义
function collectingWritable({ highWaterMark = 1024 * 1024, slowMs = 0 } = {}) {
  const parts = [];
  const w = new Writable({
    highWaterMark,
    write(chunk, _enc, cb) {
      parts.push(Buffer.from(chunk));
      if (slowMs) setTimeout(cb, slowMs);
      else cb();
    },
  });
  w.parts = parts;
  return w;
}

async function drainSource(source) {
  const parts = [];
  for await (const chunk of source) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function getJsonOrBody(server, path) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

// ---------- 三个结论与两成容差（题设硬验收） ----------

test('结论常量：三联数单一出处且取值为规范口径', () => {
  assert.equal(CONCLUSIONS.bytesPerRow, 4096);
  assert.equal(CONCLUSIONS.chunkBytes, 65536);
  assert.equal(CONCLUSIONS.chunkRows, 16);
  assert.equal(CONCLUSIONS.gatewayPolicy, 'header-driven-stream-passthrough');
  assert.equal(CONCLUSIONS.gatewayStreamBuffering, 'off');
  assert.equal(CONCLUSIONS.maxRows, 500_000);
  assert.ok(Object.isFrozen(CONCLUSIONS));
});

test('验收口径：三个结论落在题设锚点的两成容差内', () => {
  assert.ok(Math.abs(CONCLUSIONS.bytesPerRow - 4096) / 4096 <= 0.2);
  assert.ok(Math.abs(CONCLUSIONS.chunkBytes - 65_536) / 65_536 <= 0.2);
  assert.equal(CONCLUSIONS.gatewayPolicy, 'header-driven-stream-passthrough');
  // canonical 真实宽行实测与 4 KiB 规划口径偏差不超过两成
  assert.ok(Math.abs(CANONICAL_ROW_BYTES - BYTES_PER_ROW) / BYTES_PER_ROW <= 0.2,
    `canonical 实测 ${CANONICAL_ROW_BYTES} B 偏离 ${BYTES_PER_ROW} 超过两成`);
  // 50 万行按题设式子落在「几个 G」量级带（2GB~8GB 十进制）
  const peak = fullAssemblyPeakBytes({ rows: MAX_EXPORT_ROWS });
  assert.ok(peak >= 2e9 && peak <= 8e9, `peak=${peak}`);
});

test('三联数自洽：块大小 = 块内行数 × 单行口径', () => {
  assert.equal(CHUNK_ROWS * BYTES_PER_ROW, CHUNK_BYTES);
  assert.equal(CHUNK_BYTES / BYTES_PER_ROW, 16);
  assert.equal(EXPORT_COLUMNS.length, Object.keys(CANONICAL_ROW).length);
});

test('canonical 行是真实宽行且金额由明细派生、行内自洽', () => {
  assert.ok(CANONICAL_ROW_BYTES > 3000, `实测仅 ${CANONICAL_ROW_BYTES}`);
  assert.equal(CANONICAL_ROW.item_count, 7); // 1+1+2+1+2
  assert.equal(CANONICAL_ROW.total_amount_fen, 97_300); // 7900+39900+2*12900+5900+2*8900
  assert.equal(CANONICAL_ROW.paid_amount_fen, 95_300); // 减 2000 券
  const items = JSON.parse(CANONICAL_ROW.items_json);
  assert.equal(items.length, 5);
  assert.ok(JSON.parse(CANONICAL_ROW.logistics_json).nodes.length >= 7);
});

// ---------- 内存账：全量公式、并发、流式上界 ----------

test('题设式子：峰值内存 = 行数 × 单行字节数（50 万 × 4KiB = 2.048GB）', () => {
  assert.equal(fullAssemblyPeakBytes({ rows: 500_000 }), 2_048_000_000);
  assert.equal(fullAssemblyPeakBytes({ rows: 1, bytesPerRow: 100 }), 100);
});

test('单份峰值不随并发下降；进程聚合随并发线性放大', () => {
  const one = fullAssemblyPeakBytes({ rows: 1000, concurrency: 1 });
  const four = fullAssemblyPeakBytes({ rows: 1000, concurrency: 4 });
  assert.equal(one, 4_096_000);
  assert.equal(four, one * 4);
  // 并发只乘聚合，不改变单导出口径
  assert.equal(four / 4, one);
});

test('堆放大口径把序列化字节还原成事故现场的「几个 G」RSS', () => {
  assert.equal(naiveProcessRssBytes({ rows: 500_000 }), 5_120_000_000); // 2.048GB × 2.5 ≈ 5.12GB
  assert.ok(naiveProcessRssBytes({ rows: 500_000 }) > 4e9);
});

test('流式驻留上界与行数无关，且只有 MB 量级', () => {
  const resident = streamingResidentBytes();
  assert.equal(resident, 2_244_608); // 500页×4KiB + 2块×64KiB + 1连接×64KiB
  assert.ok(resident < 8 * 1024 * 1024);
  // 式子里根本没有 rows：不同行数同口径
  assert.equal(streamingResidentBytes({ pageRows: DB_PAGE_ROWS }), resident);
  const ratio = memoryBloatRatio({ rows: 500_000 });
  assert.ok(ratio > 900, `全量/流式倍数仅 ${ratio}`);
});

test('参数非法抛 RangeError', () => {
  assert.throws(() => fullAssemblyPeakBytes({ rows: 0 }), RangeError);
  assert.throws(() => fullAssemblyPeakBytes({ rows: 1, bytesPerRow: -1 }), RangeError);
  assert.throws(() => streamingResidentBytes({ chunkBytes: 0 }), RangeError);
});

test('按最大导出量选模式：50 万超预算走流式透传；小导出可全量；网关不可透传走文件链接', () => {
  assert.equal(chooseExportMode({ maxRows: 500_000 }).mode, 'stream-passthrough');
  assert.equal(chooseExportMode({ maxRows: 1000 }).mode, 'full-assembly');
  assert.equal(chooseExportMode({ maxRows: 500_000, gatewayStreamReady: false }).mode, 'file-download-link');
  assert.equal(chooseExportMode({ maxRows: 500_000, needsOfflineDecoupling: true }).mode, 'file-download-link');
  // 小导出即使声明了解耦倾向，全量峰值仍在预算内，按最大导出量口径走全量
  assert.equal(chooseExportMode({ maxRows: 10, needsOfflineDecoupling: true }).mode, 'full-assembly');
});

// ---------- CSV 序列化与确定性（核心硬约束） ----------

test('csvCell：普通原样，逗号/引号/换行按 RFC4180 转义，null 变空串', () => {
  assert.equal(csvCell('abc'), 'abc');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('a\nb'), '"a\nb"');
  assert.equal(csvCell('a\rb'), '"a\rb"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(undefined), '');
  assert.equal(csvCell(123), '123');
});

test('整份 CSV 固定表头与列序，行尾换行', () => {
  const csv = serializeCsv([{ a: 1, b: 'x,y' }], { columns: ['a', 'b'] });
  assert.equal(csv, 'a,b\n1,"x,y"\n');
  assert.equal(serializeCsvHeader(['a', 'b']), 'a,b\n');
  assert.equal(serializeCsvRow({ a: 1 }, ['a']), '1\n');
});

test('同一份数据序列化两次：文本、字节数、sha256 完全一致', () => {
  const rows = createCanonicalRows(300);
  const a = serializeCsv(rows);
  const b = serializeCsv(createCanonicalRows(300)); // 同样的确定性生成
  assert.equal(b, a);
  assert.equal(Buffer.byteLength(a), Buffer.byteLength(b));
  assert.equal(sha256Hex(a), sha256Hex(b));
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('measureRowBytes 与 Buffer 口径一致且对确定性行稳定', () => {
  assert.equal(measureRowBytes(CANONICAL_ROW), CANONICAL_ROW_BYTES);
  assert.equal(measureRowBytes(CANONICAL_ROW), measureRowBytes({ ...CANONICAL_ROW }));
});

// ---------- 分块器 ----------

test('定长切块：够一块切一块，不足等待，flush 吐尾巴', () => {
  const c = createByteChunker(4);
  assert.deepEqual(c.push(Buffer.from('12345678')).map((b) => b.toString()), ['1234', '5678']);
  const c2 = createByteChunker(4);
  assert.deepEqual(c2.push(Buffer.from('12')), []);
  assert.equal(c2.pending, 2);
  assert.deepEqual(c2.push(Buffer.from('34')).map((b) => b.toString()), ['1234']);
  assert.deepEqual(c2.flush().map((b) => b.toString()), []);
  const c3 = createByteChunker(4);
  c3.push(Buffer.from('1'));
  assert.deepEqual(c3.flush().map((b) => b.toString()), ['1']);
});

test('切块是字节边界：含中文与 emoji 被切断也能按字节重组还原', () => {
  const original = Buffer.from('导出报表-订单明细🎉'.repeat(50), 'utf8');
  const parts = chunkBytesOf(original, 37);
  assert.ok(parts.every((p) => p.length <= 37));
  assert.equal(Buffer.concat(parts).equals(original), true);
  // 纯字符串入参同样可重组
  const text = 'a,b\n中文行\n';
  assert.equal(Buffer.concat(chunkBytesOf(text, 5)).toString('utf8'), text);
});

test('chunkBytesOf 对空数据返回空数组', () => {
  assert.deepEqual(chunkBytesOf('', 16), []);
});

test('非法块大小抛错', () => {
  assert.throws(() => createByteChunker(0), RangeError);
  assert.throws(() => createByteChunker(-1), RangeError);
  assert.throws(() => createByteChunker(1.5), RangeError);
});

// ---------- 流式生产源：分页、拼接完整性、两次导出同大小 ----------

test('chunk 源分页拉取并统计，重组字节等于整份 CSV（无空文件/截断）', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, name: `n${i}` }));
  const columns = ['id', 'name'];
  const fetchBatch = pagedFetcher(rows);
  const source = createExportChunkSource({ fetchBatch, columns, chunkBytes: 32, pageRows: 7 });
  const buf = await drainSource(source);
  assert.equal(buf.toString('utf8'), serializeCsv(rows, { columns }));
  assert.equal(source.stats.rows, 25);
  assert.equal(source.stats.pages, 4); // 7+7+7+4
  assert.equal(source.stats.finished, true);
  assert.equal(source.cursor, 25);
  assert.ok(source.stats.chunks >= 1);
  assert.equal(fetchBatch.getPages(), 4);
});

test('空数据：只有表头且能正常结束；includeHeader=false 时零块', async () => {
  const s1 = createExportChunkSource({ fetchBatch: async () => [], columns: ['a'], chunkBytes: 16 });
  const b1 = await drainSource(s1);
  assert.equal(b1.toString('utf8'), 'a\n');
  const s2 = createExportChunkSource({ fetchBatch: async () => [], columns: ['a'], includeHeader: false });
  const b2 = await drainSource(s2);
  assert.equal(b2.length, 0);
  assert.equal(s2.stats.finished, true);
});

test('核心验收：同一份数据流式导出两次，块序列与总大小/指纹完全相同', async () => {
  const rows = createCanonicalRows(48); // 每行约 4.5KB
  const expected = serializeCsv(rows);
  const run = () => {
    const source = createExportChunkSource({
      fetchBatch: pagedFetcher(rows, { pageDelayMs: 0 }),
      chunkBytes: 4096,
      pageRows: 13,
    });
    return drainSource(source).then((buf) => ({ buf, chunks: source.stats.chunks, stats: source.stats }));
  };
  const r1 = await run();
  const r2 = await run();
  assert.equal(r1.buf.toString('utf8'), expected);
  assert.equal(r2.buf.toString('utf8'), expected);
  assert.equal(r1.buf.length, r2.buf.length); // 同一份数据两次同样大小
  assert.equal(sha256Hex(r1.buf), sha256Hex(r2.buf));
  assert.equal(r1.chunks, r2.chunks); // 确定性分块边界
  assert.ok(r1.buf.length > 200_000);
});

test('fetchBatch 不是函数时构造即抛', () => {
  assert.throws(() => createExportChunkSource({ fetchBatch: null }), TypeError);
});

// ---------- 取消令牌 ----------

test('取消令牌幂等、带原因、可监听', () => {
  const token = createCancelToken();
  let heard = null;
  const off = token.onCancel((r) => { heard = r; });
  assert.equal(token.cancelled, false);
  assert.equal(token.cancel('close'), true);
  assert.equal(token.cancel('again'), false);
  assert.equal(token.cancelled, true);
  assert.equal(token.reason, 'close');
  assert.equal(heard, 'close');
  assert.throws(() => token.throwIfCancelled(), ExportCancelledError);
  off();
  const token2 = createCancelToken();
  let calls = 0;
  token2.onCancel(() => { calls += 1; });
  token2.cancel();
  token2.cancel();
  assert.equal(calls, 1);
});

test('chunk 源在取消后于块边界停止，不把取消当失败抛出', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: i }));
  const source = createExportChunkSource({
    fetchBatch: pagedFetcher(rows),
    columns: ['id'],
    chunkBytes: 16,
    pageRows: 50,
  });
  const collected = [];
  await assert.doesNotReject((async () => {
    for await (const chunk of source) {
      collected.push(chunk);
      if (collected.length >= 3) source.cancel('test-disconnect');
    }
  })());
  assert.equal(source.stats.cancelled, true);
  assert.ok(Buffer.concat(collected).length < serializeCsv(rows, { columns: ['id'] }).length);
});

// ---------- 泵：背压、finish 门禁、取消 ----------

test('pumpToWritable 把源完整泵入真实 Writable，完成后 completed 且字节一致', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ id: i, v: `v${i}` }));
  const columns = ['id', 'v'];
  const source = createExportChunkSource({ fetchBatch: pagedFetcher(rows), columns, chunkBytes: 64, pageRows: 11 });
  const sink = collectingWritable();
  const result = await pumpToWritable(source, sink);
  assert.equal(result.completed, true);
  assert.equal(result.aborted, false);
  assert.equal(Buffer.concat(sink.parts).toString('utf8'), serializeCsv(rows, { columns }));
  assert.ok(sink.writableFinished);
});

test('慢消费者（write 回调延迟 + 小 highWaterMark）下泵靠 drain 背压仍完整不丢', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: i, name: `名称-${i}` }));
  const columns = ['id', 'name'];
  const source = createExportChunkSource({ fetchBatch: pagedFetcher(rows), columns, chunkBytes: 128, pageRows: 25 });
  const sink = collectingWritable({ highWaterMark: 16, slowMs: 1 });
  const result = await pumpToWritable(source, sink);
  assert.equal(result.completed, true);
  assert.equal(Buffer.concat(sink.parts).toString('utf8'), serializeCsv(rows, { columns }));
});

test('泵运行中取消令牌：返回 aborted、不 end 可写流、已写部分小于全量', async () => {
  const rows = Array.from({ length: 4000 }, (_, i) => ({ id: i }));
  const columns = ['id'];
  const token = createCancelToken();
  const source = createExportChunkSource({ fetchBatch: pagedFetcher(rows), columns, chunkBytes: 64, pageRows: 40, token });
  const sink = collectingWritable();
  let chunksSeen = 0;
  const result = await pumpToWritable(source, sink, {
    token,
    onChunk: () => {
      chunksSeen += 1;
      if (chunksSeen === 4) token.cancel('client-gone');
    },
  });
  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'client-gone');
  assert.equal(result.completed, false);
  assert.equal(sink.writableEnded, false); // 取消路径不调用 end
  assert.ok(Buffer.concat(sink.parts).length < serializeCsv(rows, { columns }).length);
  sink.destroy();
});

// ---------- 有界确认管道 ----------

test('AckedPipe 基本读写保序，取走即确认并释放', async () => {
  const pipe = createAckedPipe({ maxBufferedBytes: 1024 });
  await pipe.write(Buffer.from('aaaa'));
  await pipe.write(Buffer.from('bbbb'));
  assert.equal(pipe.queuedChunks, 2);
  assert.equal(pipe.bufferedBytes, 8);
  assert.equal((await pipe.read()).toString(), 'aaaa');
  assert.equal(pipe.bufferedBytes, 4);
  assert.equal((await pipe.read()).toString(), 'bbbb');
  pipe.end();
  assert.equal(await pipe.read(), null);
});

test('AckedPipe 容量有界：满了生产者等待，消费者读走后才放行（背压/确认）', async () => {
  const pipe = createAckedPipe({ maxBufferedBytes: 250 });
  await pipe.write(Buffer.alloc(200, 0x61)); // 200 ≤ 250，立即入队
  const second = pipe.write(Buffer.alloc(200, 0x62)); // 400 > 250，挂起等空位
  await sleep(20);
  assert.equal(pipe.queuedChunks, 1);
  assert.equal(second.__resolved, undefined); // 尚未 resolve（Promise 无状态，这里靠下面顺序证明）
  const first = await pipe.read(); // 取走 200B → 释放空位
  assert.equal(first.length, 200);
  await second; // 第二块得以入队
  assert.equal(pipe.queuedChunks, 1);
  const next = await pipe.read();
  assert.equal(next.length, 200);
  pipe.end();
});

test('AckedPipe.cancel 清空积压并拒绝等待中的读写', async () => {
  const pipe = createAckedPipe({ maxBufferedBytes: 100 });
  const waitingRead = pipe.read(); // 空管道：消费者等数据
  const blockedWrite = pipe.write(Buffer.alloc(200)); // 200 > 容量 100：生产者等空位
  await sleep(20);
  assert.equal(pipe.queuedChunks, 0);
  pipe.cancel('connection-closed');
  assert.equal(pipe.cancelled, true);
  assert.equal(pipe.bufferedBytes, 0);
  await assert.rejects(waitingRead, ExportCancelledError);
  await assert.rejects(blockedWrite, ExportCancelledError);
  await assert.rejects(pipe.write(Buffer.from('x')), ExportCancelledError);
  await assert.rejects(pipe.read(), ExportCancelledError);
});

// ---------- 断连泄漏仿真 ----------

test('反例复现：不监听关闭时，客户端 1 万行处断开后积压涨到约 2GB', () => {
  const leak = simulateClientDisconnect({ guarded: false });
  assert.equal(leak.stoppedAtRow, MAX_EXPORT_ROWS);
  assert.equal(leak.finalBacklogBytes, (500_000 - 10_000) * BYTES_PER_ROW);
  assert.equal(leak.peakBacklogBytes, 2_007_040_000);
});

test('修复：监听关闭并在页边界停生产，积压上界 = 一个取数页（约 2MB）', () => {
  const fixed = simulateClientDisconnect({ guarded: true });
  assert.equal(fixed.stoppedAtRow, 10_000 + DB_PAGE_ROWS);
  assert.equal(fixed.peakBacklogBytes, DB_PAGE_ROWS * BYTES_PER_ROW);
  assert.ok(fixed.peakBacklogBytes < 3 * 1024 * 1024);
  const leak = simulateClientDisconnect({ guarded: false });
  assert.ok(leak.peakBacklogBytes / fixed.peakBacklogBytes > 900);
});

// ---------- 网关头策略与转发模型 ----------

test('响应头归一化大小写不敏感', () => {
  const h = normalizeHeaders({ 'Content-Type': 'text/csv', 'X-ACCEL-BUFFERING': 'no' });
  assert.equal(h['content-type'], 'text/csv');
  assert.equal(h['x-accel-buffering'], 'no');
  assert.equal(normalizeHeaders({ A: ['x', 'y'] }).a, 'x,y');
});

test('网关按响应头判断流式：各种契约信号命中，普通 JSON 走缓冲', () => {
  assert.equal(inspectStreamHeaders(buildExportResponseHeaders()).stream, true);
  assert.equal(inspectStreamHeaders({ 'X-Accel-Buffering': 'no' }).stream, true);
  assert.equal(inspectStreamHeaders({ 'X-Export-Stream': '1' }).stream, true);
  assert.equal(inspectStreamHeaders({ 'Content-Type': 'text/csv', 'Transfer-Encoding': 'chunked' }).stream, true);
  assert.equal(inspectStreamHeaders({ 'Content-Type': 'application/json' }).stream, false);
  assert.equal(inspectStreamHeaders({}).stream, false);
  const decision = decideGatewayForwarding(buildExportResponseHeaders());
  assert.equal(decision.mode, 'passthrough');
  assert.equal(decision.bufferWholeBody, false);
  const buffered = decideGatewayForwarding({ 'Content-Type': 'application/json' });
  assert.equal(buffered.mode, 'buffer');
  assert.equal(buffered.bufferWholeBody, true);
});

test('网关透传模式逐块转发：下游在源结束前就收到数据', async () => {
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const source = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('chunk-0-');
      yield Buffer.from('chunk-1-');
      await gate; // 模拟生产端慢
      yield Buffer.from('chunk-2-');
    },
  };
  const downstream = { parts: [], write(c) { this.parts.push(Buffer.from(c)); return true; }, end() { this.ended = true; } };
  const done = forwardThroughGateway({ headers: buildExportResponseHeaders(), source, downstream });
  await waitFor(() => downstream.parts.length >= 2);
  assert.equal(downstream.parts.length, 2); // 门未开，已有两块即时到达下游
  releaseGate();
  const { metrics } = await done;
  assert.equal(metrics.mode, 'passthrough');
  assert.equal(metrics.chunksOut, 3);
  assert.equal(Buffer.concat(downstream.parts).toString(), 'chunk-0-chunk-1-chunk-2-');
  assert.equal(downstream.ended, true);
  assert.ok(metrics.maxBufferedBytes <= 9);
});

test('网关缓冲模式「攒完再发」：源未结束下游一块都收不到，结束后收到整个 body', async () => {
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const source = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('aa');
      yield Buffer.from('bb');
      await gate;
      yield Buffer.from('cc');
    },
  };
  const downstream = { parts: [], write(c) { this.parts.push(Buffer.from(c)); return true; } };
  const done = forwardThroughGateway({ headers: { 'Content-Type': 'application/json' }, source, downstream });
  await sleep(30);
  assert.equal(downstream.parts.length, 0); // 缓冲：攒着不发
  releaseGate();
  const { metrics } = await done;
  assert.equal(metrics.mode, 'buffer');
  assert.equal(downstream.parts.length, 1);
  assert.equal(Buffer.concat(downstream.parts).toString(), 'aabbcc');
  assert.equal(metrics.maxBufferedBytes, 6);
  assert.equal(metrics.bytesOut, 6);
});

test('规模账：缓冲模式网关滞留整个导出（2GB），透传只滞留一个块（64KiB，差 31250 倍）', () => {
  const total = MAX_EXPORT_ROWS * BYTES_PER_ROW;
  const buf = gatewayMemoryAtScale({ totalBytes: total, mode: 'buffer' });
  const pass = gatewayMemoryAtScale({ totalBytes: total, mode: 'passthrough' });
  assert.equal(buf.maxBufferedBytes, total);
  assert.equal(pass.maxBufferedBytes, CHUNK_BYTES);
  assert.equal(buf.amplification, 1);
  assert.equal(pass.amplification, 31_250);
  assert.throws(() => gatewayMemoryAtScale({ totalBytes: 1, mode: 'unknown' }), RangeError);
});

// ---------- 两种交付形态对照与排序 ----------

test('实现成本清单：流式 21 分（含排障复杂度），文件链接 18 分，机制各 8 项', () => {
  const s = implementationCost('stream-direct');
  const f = implementationCost('file-link');
  assert.equal(s.mechanismCount, 8);
  assert.equal(f.mechanismCount, 8);
  assert.equal(s.effortPoints, 15);
  assert.equal(f.effortPoints, 16);
  assert.equal(s.points, 21); // 15 + 6 排障复杂度
  assert.equal(f.points, 18); // 16 + 2
  assert.throws(() => implementationCost('websocket'), RangeError);
});

test('默认画像资源账：流式内存 MB 级且零存储；文件链接留存 20 份 ≈ 41GB', () => {
  const s = approachMetrics('stream-direct');
  const f = approachMetrics('file-link');
  assert.ok(s.appPeakBytes < 3 * 1024 * 1024);
  assert.equal(s.gatewayPeakBytes, CHUNK_BYTES);
  assert.equal(s.storageBytes, 0);
  assert.equal(s.heldConnections, 1);
  assert.equal(f.storageBytes, 20 * MAX_EXPORT_ROWS * BYTES_PER_ROW);
  assert.ok(f.storageBytes > 40e9);
  assert.equal(f.gatewayPeakBytes, 0);
  // 反例画像：网关只能缓冲时，流式网关侧峰值 = 整个导出
  const sBuf = approachMetrics('stream-direct', { gatewayMode: 'buffer' });
  assert.equal(sBuf.gatewayPeakBytes, MAX_EXPORT_ROWS * BYTES_PER_ROW);
});

test('默认加权排序：流式透传胜出，分数在 (0,1] 且排序稳定', () => {
  const decision = chooseExportApproach();
  assert.equal(decision.winner, 'stream-direct');
  assert.equal(decision.ranked[0].kind, 'stream-direct');
  assert.ok(decision.ranked[0].score > decision.ranked[1].score);
  for (const m of decision.ranked) {
    assert.ok(m.resourceScore > 0 && m.resourceScore <= 1);
    assert.ok(m.implementationScore > 0 && m.implementationScore <= 1);
    assert.ok(m.score > 0 && m.score <= 1);
  }
});

test('真权衡：只按实现成本（权重 0）排序时文件+链接凭可排查/可重试反超', () => {
  const costOnly = chooseExportApproach({ resourceWeight: 0, implementationWeight: 1 });
  assert.equal(costOnly.winner, 'file-link');
  const resourceOnly = chooseExportApproach({ resourceWeight: 1, implementationWeight: 0 });
  assert.equal(resourceOnly.winner, 'stream-direct');
  assert.throws(() => rankExportApproaches([], {}), RangeError);
  assert.throws(() => rankExportApproaches([approachMetrics('stream-direct')], { resourceWeight: 2 }), RangeError);
});

// ---------- 真实 HTTP 端到端 ----------

test('HTTP 端到端：两次导出同数据同大小同指纹，响应头命中网关流式契约', async (t) => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, name: `商品-${i + 1}`, note: i % 3 === 0 ? '含,逗号' : '普通' }));
  const columns = ['id', 'name', 'note'];
  const events = [];
  const handler = createExportRequestHandler({
    fetchBatch: pagedFetcher(rows, { pageDelayMs: 1 }),
    columns,
    chunkBytes: 96,
    pageRows: 17,
    onEvent: (e) => events.push(e),
  });
  const server = await startServer(handler);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
  });

  const expected = serializeCsv(rows, { columns });
  const a = await getJsonOrBody(server, '/export');
  const b = await getJsonOrBody(server, '/export');
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.body.toString('utf8'), expected);
  assert.equal(b.body.toString('utf8'), expected);
  assert.equal(a.body.length, b.body.length); // 同一份数据两次同样大小
  assert.equal(sha256Hex(a.body), sha256Hex(b.body));
  assert.equal(sha256Hex(a.body), sha256Hex(expected));
  // 真实响应头就能被网关策略判定为流式
  assert.equal(inspectStreamHeaders(a.headers).stream, true);
  assert.equal(a.headers['x-accel-buffering'], 'no');
  assert.equal(a.headers['x-export-stream'], '1');
  assert.match(a.headers['content-type'], /text\/csv/);
  assert.equal(a.headers['transfer-encoding'], 'chunked'); // 未设 Content-Length → 分块
  assert.ok(events.some((e) => e.type === 'pump-result' && e.result.completed === true));
});

test('HTTP 客户端中途断开：连接关闭取消生产端、取数停在页边界，服务随后仍可正常导出', async (t) => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, name: `r${i + 1}` }));
  const columns = ['id', 'name'];
  let pagesFetched = 0;
  let closeEvent = null;
  const fetchBatch = async (cursor, size) => {
    pagesFetched += 1;
    await sleep(15); // 页粒度延迟，让取消发生在页之间可观测
    return rows.slice(cursor, cursor + size);
  };
  const handler = createExportRequestHandler({
    fetchBatch,
    columns,
    chunkBytes: 256,
    pageRows: 100,
    onEvent: (e) => { if (e.type === 'connection-close') closeEvent = e; },
  });
  const server = await startServer(handler);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
  });
  const port = server.address().port;

  // 发起下载，收到少量字节后主动销毁连接（模拟客户端中途断开）
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/export', method: 'GET' }, (res) => {
      let got = 0;
      res.on('data', (c) => {
        got += c.length;
        if (got >= 128) req.destroy();
      });
      res.on('close', () => resolve());
      res.on('error', () => resolve());
    });
    req.on('error', () => resolve()); // destroy 可能带 ECONNRESET
    req.end();
  });

  assert.ok(await waitFor(() => closeEvent && closeEvent.cancelled === true, 3000), '服务端应收到连接关闭并取消');
  await sleep(60); // 等在途的那一页收尾（页延迟 15ms）
  const settledPages = pagesFetched;
  await sleep(150);
  assert.equal(pagesFetched, settledPages, '取消后生产端不再翻页');
  assert.ok(settledPages < 10, `断开时只应取了寥寥几页，实际 ${settledPages}`);

  // 服务没被断连拖垮：再来一次完整导出，内容完整
  const probe = await getJsonOrBody(server, '/export');
  assert.equal(probe.status, 200);
  const expected = serializeCsv(rows, { columns });
  assert.equal(probe.body.toString('utf8'), expected);
  assert.equal(probe.body.length, Buffer.byteLength(expected));
});

test('HTTP 响应头与 nginx 样例配置的契约一致（配置文件存在且含关键指令）', async () => {
  const { readFile } = await import('node:fs/promises');
  const conf = await readFile(new URL('../gateway/nginx-export.example.conf', import.meta.url), 'utf8');
  assert.match(conf, /proxy_buffering off/);
  assert.match(conf, /X-Accel-Buffering/);
  assert.match(conf, /proxy_read_timeout 3600s/);
  const headers = buildExportResponseHeaders();
  assert.equal(headers['X-Accel-Buffering'], 'no'); // 与配置里的双保险对应
});
