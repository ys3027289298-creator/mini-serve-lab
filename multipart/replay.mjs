#!/usr/bin/env node
// 确定性重放与三结论取证脚本。
// 复现题述事故请求：Content-Type 里的 boundary 带双引号，且经过代理后
// 请求头名变成首字母大写（Content-Type）。请求体分隔符用去掉引号的真实边界。
// 同一请求解析两次，要求结果逐字段深相等、sha256 一致；并覆盖头名大小写、
// 引号写法、部分数量上限、纯表单反例等矩阵。产物写到 artifacts/multipart-replay.json。
//
// 运行：node multipart/replay.mjs   （或 npm run replay:multipart）

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_PARTS,
  MultipartLimitError,
  boundaryOf,
  parseFormRequest,
  parseMultipartRequest,
  splitParts,
} from './src/multipart.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const artifactsDir = path.join(repoRoot, 'artifacts');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const stableStringify = (value) => JSON.stringify(value);

// 按显式帧拼接 multipart 请求体（CRLF 行尾）：每个 section 给出头行与内容，
// 段间以 "--boundary" 分隔，结束于 "--boundary--"。
function frameBody(boundary, sections) {
  const lines = [];
  for (const sec of sections) {
    lines.push(`--${boundary}`);
    lines.push(...sec.headerLines);
    lines.push('');
    lines.push(sec.content);
  }
  lines.push(`--${boundary}--`);
  lines.push('');
  return lines.join('\r\n');
}

function incidentBody(boundary) {
  return frameBody(boundary, [
    {
      headerLines: ['Content-Disposition: form-data; name="order"'],
      content: 'ORD-2026-1206',
    },
    {
      headerLines: [
        'Content-Disposition: form-data; name="file"; filename="report.txt"',
        'Content-Type: text/plain',
      ],
      content: 'hello-upload',
    },
  ]);
}

// 事故前的引号不兼容提取器（题述「正则只处理不带引号的情况」的最小复现）：
// 只认裸 token，遇到带引号的 boundary 拿不到值 -> 解析为空。
function legacyQuoteBlindBoundaryOf(contentType) {
  const m = /boundary=([A-Za-z0-9_'+,\-./:=?]+)/i.exec(String(contentType ?? ''));
  return m ? m[1] : '';
}

// 另一种常见旧写法：能截到引号串但不剥引号，拿带引号的字面量去切分 -> 0 段。
function legacyNoUnquoteBoundaryOf(contentType) {
  const m = /boundary=([^;]+)/i.exec(String(contentType ?? ''));
  return m ? m[1].trim() : null;
}

const evidence = {
  script: 'multipart/replay.mjs',
  nodeVersion: process.version,
  platform: process.platform + ' ' + process.arch,
  generatedFor: 'multipart 上传边界/头大小写/部分上限修复',
  defaultMaxParts: DEFAULT_MAX_PARTS,
};

// ---------- 1) 事故请求：引号边界 + 代理首字母大写头，重放两次 ----------
const REAL_BOUNDARY = '----mpIncident2026';
const quotedContentType = `multipart/form-data; boundary="${REAL_BOUNDARY}"`;
const incidentHeaders = { 'Content-Type': quotedContentType }; // 代理改写后的键名
const incidentBodyText = incidentBody(REAL_BOUNDARY);

const runA = parseMultipartRequest({ headers: incidentHeaders, body: incidentBodyText });
const runB = parseMultipartRequest({ headers: { ...incidentHeaders }, body: incidentBodyText });
const hashA = sha256(stableStringify(runA));
const hashB = sha256(stableStringify(runB));
assert.equal(runA.ok, true, `事故请求应解析成功：${JSON.stringify(runA)}`);
assert.equal(runA.reason, 'parsed');
assert.equal(runA.boundary, REAL_BOUNDARY, '引号必须被去掉，真实边界不含引号');
assert.equal(runA.partCount, 2);
assert.equal(runA.fields.order, 'ORD-2026-1206');
assert.equal(runA.files.length, 1);
assert.equal(runA.files[0].filename, 'report.txt');
assert.equal(runA.files[0].type, 'text/plain');
assert.equal(runA.files[0].size, 'hello-upload'.length); // files 只暴露元数据与 size，不含内容
assert.deepEqual(runA, runB, '同一份请求重放两次解析结果必须深相等');
assert.equal(hashA, hashB, '两次结果的 sha256 必须一致');

// 对照：旧写法在同一请求上的失败
const legacyBlind = legacyQuoteBlindBoundaryOf(quotedContentType);
const legacyRaw = legacyNoUnquoteBoundaryOf(quotedContentType);
const legacyBlindParts = splitParts(incidentBodyText, legacyBlind);
const legacyRawParts = splitParts(incidentBodyText, legacyRaw);
const legacyViaEntry = parseMultipartRequest({
  headers: { 'content-type': `multipart/form-data; boundary=${legacyRaw}` }, // 旧代码把带引号原文塞回头
  body: incidentBodyText,
});
evidence.incident = {
  request: {
    headers: incidentHeaders,
    contentTypeHeader: quotedContentType,
    boundaryDeclaredInHeader: `"${REAL_BOUNDARY}"`,
    realBoundaryAfterUnquote: REAL_BOUNDARY,
    bodyDelimiter: `--${REAL_BOUNDARY}`,
    bodyBytes: Buffer.byteLength(incidentBodyText),
  },
  replay: {
    runA,
    runB,
    deepEqual: true,
    sha256A: hashA,
    sha256B: hashB,
    hashEqual: hashA === hashB,
  },
  legacyBugContrast: {
    quoteBlindExtractorReturns: legacyBlind,
    quoteBlindParts: legacyBlindParts.length,
    captureWithoutUnquoteReturns: legacyRaw,
    captureWithoutUnquoteParts: legacyRawParts.length,
    entryWithQuotedLiteralBoundaryReason: legacyViaEntry.reason,
    note: '旧正则对带引号边界取空/取到含引号字面量，splitParts 得到 0 段，服务端报「解析不到边界」；新提取器去引号后得到真实边界，2 段全部切出。',
  },
};

// ---------- 2) 头名大小写 × 引号写法矩阵，每组重放两次 ----------
const headerKeys = ['content-type', 'Content-Type', 'CONTENT-TYPE', 'Content-type'];
const boundaryStyles = [
  { label: 'quoted-dashes', headerValue: `"${REAL_BOUNDARY}"`, real: REAL_BOUNDARY },
  { label: 'unquoted-dashes', headerValue: REAL_BOUNDARY, real: REAL_BOUNDARY },
  { label: 'quoted-with-space', headerValue: '"a b boundary"', real: 'a b boundary' },
];
const matrix = [];
for (const key of headerKeys) {
  for (const style of boundaryStyles) {
    const ct = `multipart/form-data; boundary=${style.headerValue}`;
    const body = incidentBody(style.real);
    const headers = { [key]: ct };
    const r1 = parseMultipartRequest({ headers, body });
    const r2 = parseMultipartRequest({ headers: { ...headers }, body });
    const h1 = sha256(stableStringify(r1));
    const h2 = sha256(stableStringify(r2));
    assert.equal(r1.ok, true, `${key} / ${style.label} 应成功：${r1.reason} ${JSON.stringify(r1).slice(0, 200)}`);
    assert.equal(r1.boundary, style.real);
    assert.equal(r1.partCount, 2);
    assert.deepEqual(r1, r2);
    assert.equal(h1, h2);
    matrix.push({ headerKey: key, style: style.label, extractedBoundary: r1.boundary, partCount: r1.partCount, replayEqual: true, sha256: h1.slice(0, 16) });
  }
}

// 头容器形态：普通对象 / WHATWG Headers / Map / 二元组数组
const headerContainers = [
  ['plain-object', { 'Content-Type': quotedContentType }],
  ['Headers', new Headers({ 'Content-Type': quotedContentType })],
  ['Map', new Map([['Content-Type', quotedContentType]])],
  ['pairs-array', [['Content-Type', quotedContentType]]],
];
const containerChecks = [];
for (const [label, headers] of headerContainers) {
  const r = parseMultipartRequest({ headers, body: incidentBodyText });
  assert.equal(r.ok, true, `${label} 头容器应取到 Content-Type：${r.reason}`);
  assert.equal(r.boundary, REAL_BOUNDARY);
  containerChecks.push({ container: label, reason: r.reason, boundary: r.boundary, partCount: r.partCount });
}
evidence.headerMatrix = { headerKeys, boundaryStyles: boundaryStyles.map((s) => s.label), variants: matrix.length, allReplayEqual: matrix.every((m) => m.replayEqual), matrix, containerChecks };

// ---------- 3) 部分数量上限：边界值精确性 ----------
function bodyWithParts(n) {
  const sections = [];
  for (let i = 0; i < n; i += 1) {
    sections.push({
      headerLines: [`Content-Disposition: form-data; name="f${i}"`],
      content: `v${i}`,
    });
  }
  return frameBody('cap', sections);
}
const capChecks = [];
for (const n of [2, 99, 100]) {
  const r = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=cap' }, body: bodyWithParts(n) });
  assert.equal(r.ok, true, `n=${n} 应在上限内：${r.reason}`);
  assert.equal(r.partCount, n);
  capChecks.push({ parts: n, maxParts: DEFAULT_MAX_PARTS, outcome: 'accepted', partCount: r.partCount });
}
const overDefault = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=cap' }, body: bodyWithParts(101) });
assert.equal(overDefault.ok, false);
assert.equal(overDefault.reason, 'too_many_parts');
assert.equal(overDefault.maxParts, DEFAULT_MAX_PARTS);
capChecks.push({ parts: 101, maxParts: DEFAULT_MAX_PARTS, outcome: 'rejected', reason: overDefault.reason, reportedCount: overDefault.partCount });

const explicitCap = parseMultipartRequest(
  { headers: { 'Content-Type': 'multipart/form-data; boundary=cap' }, body: bodyWithParts(3) },
  { maxParts: 2 },
);
assert.equal(explicitCap.reason, 'too_many_parts');
assert.equal(explicitCap.maxParts, 2);
capChecks.push({ parts: 3, maxParts: 2, outcome: 'rejected', reason: explicitCap.reason });

let threw = null;
try {
  splitParts(bodyWithParts(101), 'cap');
} catch (error) {
  threw = error;
}
assert.ok(threw instanceof MultipartLimitError, 'splitParts 超限应抛 MultipartLimitError');
assert.equal(threw.code, 'TOO_MANY_PARTS');
capChecks.push({ parts: 101, directSplit: 'throws MultipartLimitError', code: threw.code, count: threw.count });
evidence.partLimit = { defaultMaxParts: DEFAULT_MAX_PARTS, checks: capChecks };

// ---------- 4) 反例：纯表单 / 非 multipart 不得走进文件分支 ----------
const urlencodedBody = 'name=zhangsan&age=28&note=' + encodeURIComponent('纯表单&不含文件');
const urlencodedViaRouter = parseFormRequest({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: urlencodedBody });
assert.equal(urlencodedViaRouter.kind, 'urlencoded');
assert.equal(urlencodedViaRouter.fields.name, 'zhangsan');
assert.equal(urlencodedViaRouter.fields.age, '28');
assert.equal(urlencodedViaRouter.fields.note, '纯表单&不含文件');
assert.equal(urlencodedViaRouter.files.length, 0);
const urlencodedAsMultipart = parseMultipartRequest({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: urlencodedBody });
assert.equal(urlencodedAsMultipart.ok, false);
assert.equal(urlencodedAsMultipart.reason, 'not_multipart');

const fieldsOnlyBody = frameBody('formonly', [
  { headerLines: ['Content-Disposition: form-data; name="title"'], content: '一周总结' },
  { headerLines: ['Content-Disposition: form-data; name="tags"'], content: 'a,b,c' },
]);
const fieldsOnly = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary="formonly"' }, body: fieldsOnlyBody });
assert.equal(fieldsOnly.ok, true);
assert.equal(fieldsOnly.partCount, 2);
assert.deepEqual(fieldsOnly.files, []);
assert.equal(fieldsOnly.fields.title, '一周总结');
assert.equal(fieldsOnly.fields.tags, 'a,b,c');

const missingCt = parseMultipartRequest({ headers: {}, body: incidentBodyText });
assert.equal(missingCt.reason, 'missing_content_type');
const noBoundary = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data' }, body: incidentBodyText });
assert.equal(noBoundary.reason, 'boundary_unavailable');
evidence.counterexamples = {
  urlencoded: { routerReason: urlencodedViaRouter.reason, kind: urlencodedViaRouter.kind, fields: urlencodedViaRouter.fields, files: urlencodedViaRouter.files.length, multipartEntryReason: urlencodedAsMultipart.reason },
  fieldsOnlyMultipart: { reason: fieldsOnly.reason, partCount: fieldsOnly.partCount, fileCount: fieldsOnly.files.length, fields: fieldsOnly.fields },
  missingContentTypeReason: missingCt.reason,
  multipartWithoutBoundaryReason: noBoundary.reason,
};

// ---------- 5) 写产物 ----------
await mkdir(artifactsDir, { recursive: true });
const outPath = path.join(artifactsDir, 'multipart-replay.json');
await writeFile(outPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');

console.log('[multipart-replay] incident replay equal=%s hash=%s', hashA === hashB, hashA.slice(0, 16));
console.log('[multipart-replay] header matrix variants=%d allReplayEqual=%s', matrix.length, evidence.headerMatrix.allReplayEqual);
console.log('[multipart-replay] header containers=%s', containerChecks.map((c) => `${c.container}:${c.partCount}`).join(', '));
console.log('[multipart-replay] part limit default=%d checks=%d (101 rejected: %s)', DEFAULT_MAX_PARTS, capChecks.length, overDefault.reason);
console.log('[multipart-replay] legacy quoted failure -> blind=%j rawParts=%d unquotedLiteralParts=%d', legacyBlind, legacyBlindParts.length, legacyRawParts.length);
console.log('[multipart-replay] wrote', path.relative(repoRoot, outPath));
