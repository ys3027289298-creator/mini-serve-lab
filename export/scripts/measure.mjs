#!/usr/bin/env node
// 三个结论的可复算口径脚本：node export/scripts/measure.mjs
// 不依赖任何外部包；输出常量、canonical 实测字节、全量/流式内存账与两方案排序。
import {
  CONCLUSIONS,
  CANONICAL_ROW_BYTES,
  EXPORT_COLUMNS,
  MAX_EXPORT_ROWS,
  fullAssemblyPeakBytes,
  naiveProcessRssBytes,
  streamingResidentBytes,
  memoryBloatRatio,
  gatewayMemoryAtScale,
  chooseExportMode,
  chooseExportApproach,
  simulateClientDisconnect,
} from '../src/export.mjs';

const gb = (n) => `${(n / 1e9).toFixed(3)} GB（${(n / 1024 ** 3).toFixed(2)} GiB）`;

console.log('=== 三个结论（CONCLUSIONS）===');
console.log(JSON.stringify(CONCLUSIONS, null, 2));
console.log(`canonical 宽行实测：${CANONICAL_ROW_BYTES} B / 行，${EXPORT_COLUMNS.length} 列`);
console.log(`实测相对规划口径 ${CONCLUSIONS.bytesPerRow} B 的偏差：${((CANONICAL_ROW_BYTES - CONCLUSIONS.bytesPerRow) / CONCLUSIONS.bytesPerRow * 100).toFixed(1)}%（两成内）`);

console.log('\n=== 50 万行内存账（题设式子：峰值 = 行数 × 单行字节）===');
const full = fullAssemblyPeakBytes({ rows: MAX_EXPORT_ROWS });
console.log(`全量序列化口径峰值：${gb(full)}`);
console.log(`含对象图堆放大 ×2.5 的进程 RSS 口径：${gb(naiveProcessRssBytes({ rows: MAX_EXPORT_ROWS }))}`);
console.log(`4 并发聚合：${gb(fullAssemblyPeakBytes({ rows: MAX_EXPORT_ROWS, concurrency: 4 }))}（单份峰值不随并发下降）`);
const stream = streamingResidentBytes();
console.log(`流式驻留上界（1 页 + 2 块 + 连接缓冲）：${stream} B ≈ ${(stream / 1024 / 1024).toFixed(2)} MiB`);
console.log(`全量/流式驻留倍数：${memoryBloatRatio({ rows: MAX_EXPORT_ROWS })}×`);

console.log('\n=== 网关策略规模账 ===');
console.log('透传：', gatewayMemoryAtScale({ totalBytes: full, mode: 'passthrough' }));
console.log('缓冲：', gatewayMemoryAtScale({ totalBytes: full, mode: 'buffer' }));

console.log('\n=== 断连泄漏对比（客户端在 1 万行处断开）===');
console.log('无取消：', simulateClientDisconnect({ guarded: false }));
console.log('有取消（页边界停止）：', simulateClientDisconnect({ guarded: true }));

console.log('\n=== 按最大导出量选模式 ===');
console.log(chooseExportMode({ maxRows: MAX_EXPORT_ROWS }));
console.log(chooseExportMode({ maxRows: 1000, memoryBudgetBytes: 256 * 1024 * 1024 }));
console.log(chooseExportMode({ maxRows: MAX_EXPORT_ROWS, gatewayStreamReady: false }));

console.log('\n=== 两种交付形态排序（默认画像）===');
const decision = chooseExportApproach();
for (const m of decision.ranked) {
  console.log(
    `${m.kind}: score=${m.score} resourceScore=${m.resourceScore} implScore=${m.implementationScore} ` +
    `resourceFootprint=${gb(m.resourceFootprintBytes)} implCost=${m.implementationCost}分`,
  );
}
console.log('winner:', decision.winner);
