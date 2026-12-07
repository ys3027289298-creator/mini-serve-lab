#!/usr/bin/env node
// 事故复现台：安卓客户端大面积闪退（堆栈指向 JSON 解析）→ 四条服务端修复的端到端回放。
// 用法：node bench/http-egress-incident.mjs
// 任何一条不变量不满足就以非零退出码结束；全部通过打印 ALL CHECKS PASSED。
// 纯 Node 内置模块，无外部依赖，确定性数据（不依赖随机数/时间）。

import { buildResponse, verifyEgress, decodeResponse, assertEgress } from '../egress/src/egress.mjs';
import { convertLegacyRows, isValidUtf8 } from '../charset/src/charset.mjs';
import { lengthMismatch } from '../compress/src/compress.mjs';
import { baseType } from '../contenttype/src/contenttype.mjs';
import zlib from 'node:zlib';

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(name);
    console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function section(title) {
  console.log(`\n===== ${title} =====`);
}

// 大小写不敏感的头读取（真实 HTTP 头字段名不区分大小写）
function header(res, name) {
  const want = name.toLowerCase();
  const hit = Object.entries(res.headers).find(([k]) => k.toLowerCase() === want);
  return hit ? hit[1] : undefined;
}

// 模拟安卓客户端：4.4 及以上的解析器对「声明 JSON 但首字符不是 JSON 起始符」直接崩溃；
// 4.3 的老版本只把解析失败记成日志、不崩。新服务端下两条路径都不会走到坏解析。
function androidClient({ osVersion = '4.4', res }) {
  if (res.status === 415) return { outcome: 'http-415', handled: true };
  const bytes = decodeResponse(res);
  const ct = header(res, 'content-type') || '';
  if (baseType(ct) === 'application/json') {
    try {
      return { outcome: 'json-ok', value: JSON.parse(bytes.toString('utf8')), crashed: false };
    } catch (err) {
      const [major, minor = 0] = String(osVersion).split('.').map(Number);
      const crashes = major > 4 || (major === 4 && minor >= 4);
      return crashes
        ? { outcome: 'crash', reason: err.message, firstByte: bytes[0] }
        : { outcome: 'parse-error-logged', reason: err.message };
    }
  }
  return { outcome: 'text', value: bytes.toString('utf8') };
}

// 模拟链路中的网关：透传并把头名归一为小写、追加 Via；不改 body
function gatewayForward(res) {
  const headers = {};
  for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = v;
  headers['via'] = '1.1 feedback-gateway';
  return { ...res, headers };
}
// 出问题的网关分支：把 content-type 改写错（链路比想象中长时的典型事故）
function gatewayRewriteContentType(res, wrongType) {
  const headers = { ...res.headers, 'content-type': wrongType };
  return { ...res, headers };
}

console.log('mini-serve-lab · HTTP 响应头事故端到端复现');
console.log(`node ${process.version} · cwd ${process.cwd()}`);

// ---------- 场景 0：旧故障本身可复现 ----------
section('场景 0：复现旧故障 —— 文本体被声明成 application/json');
const oldBuggy = {
  status: 200,
  headers: { 'content-type': 'application/json' }, // 照着默认值写死
  body: Buffer.from('服务异常：库存服务不可用', 'utf8'),
};
let oldCrash44 = null;
try {
  JSON.parse(oldBuggy.body.toString('utf8'));
} catch (err) {
  oldCrash44 = { message: err.message, firstChar: oldBuggy.body.toString('utf8')[0] };
}
check('旧响应第一个字符就导致 JSON 解析失败', !!oldCrash44, oldCrash44?.message);
check('首字符是「服」而非 JSON 起始符', oldCrash44?.firstChar === '服', `首字符=${oldCrash44?.firstChar}`);
const oldClient44 = androidClient({ osVersion: '4.4', res: oldBuggy });
// androidClient 会 decodeResponse（无编码，原样）并按 json 解析 -> 4.4 崩溃
check('安卓 4.4+ 客户端在旧响应上崩溃', oldClient44.outcome === 'crash', `outcome=${oldClient44.outcome}`);
const oldClient43 = androidClient({ osVersion: '4.3', res: oldBuggy });
check('安卓 4.3 只报错不崩（与线上现象一致）', oldClient43.outcome === 'parse-error-logged');

// ---------- 场景 1：Content-Type 跟着实际内容走 ----------
section('场景 1：v2.3.1 接口 —— 成功 JSON 与出错纯文本分支');
const successRes = buildResponse({
  json: { version: 'v2.3.1', code: 0, orders: [{ id: 'o-1', amount: 99 }] },
  accept: 'application/json, text/plain',
  acceptEncoding: 'gzip',
});
check('成功分支声明 application/json; charset=utf-8',
  header(successRes, 'content-type') === 'application/json; charset=utf-8', header(successRes, 'content-type'));
check('成功分支出口断言通过', assertEgress(successRes)?.status === 200);
const okClient = androidClient({ osMajor: 4, res: successRes });
check('安卓 4.4+ 读成功分支拿到 JSON 且不崩', okClient.outcome === 'json-ok' && okClient.value.version === 'v2.3.1',
  okClient.outcome);

const errorRes = buildResponse({
  text: 'HTTP 500: 库存服务暂时不可用',
  accept: 'application/json, text/plain',
});
check('出错文本分支声明 text/plain; charset=utf-8（不再照抄 JSON 默认值）',
  header(errorRes, 'content-type') === 'text/plain; charset=utf-8', header(errorRes, 'content-type'));
check('文本分支头里不含 application/json', !/application\/json/.test(header(errorRes, 'content-type')));
check('文本分支出口断言通过', verifyEgress(errorRes).ok);
const errClient44 = androidClient({ osMajor: 4, res: errorRes });
check('安卓 4.4+ 读出错分支按文本处理，不触发 JSON 解析崩溃',
  errClient44.outcome === 'text' && errClient44.value.includes('库存服务暂时不可用'), errClient44.outcome);
const errClientIos = androidClient({ osMajor: 17, res: errorRes });
check('iOS 客户端同样按文本正确展示错误', errClientIos.outcome === 'text');

// ---------- 场景 2：Accept 协商真正生效 ----------
section('场景 2：Accept 协商 —— json / text / 不支持 -> 415 + Allow');
const negJson = buildResponse({
  accept: 'application/json, text/plain',
  representations: { 'application/json': { ok: true }, 'text/plain': 'ok' },
});
check('Accept: application/json, text/plain 协商出 JSON（默认优先）',
  baseType(header(negJson, 'content-type')) === 'application/json');

const negText = buildResponse({
  accept: 'text/plain',
  representations: { 'application/json': { ok: true }, 'text/plain': '协商后的纯文本' },
});
check('Accept: text/plain 协商出 text/plain 并真的按文本序列化',
  header(negText, 'content-type') === 'text/plain; charset=utf-8' && negText.body.toString('utf8') === '协商后的纯文本');

const negQ = buildResponse({
  accept: 'application/json;q=0.1, text/plain;q=0.9',
  representations: { 'application/json': { ok: true }, 'text/plain': '质量值优先文本' },
});
check('q 值协商：q=0.9 的 text/plain 胜出', baseType(header(negQ, 'content-type')) === 'text/plain');

const rejected = buildResponse({ accept: 'application/xml', json: { secret: true } });
check('不支持的 Accept 返回 415（而不是悄悄 200 回退 JSON）', rejected.status === 415, `status=${rejected.status}`);
check('415 带 Allow 头列出支持类型', header(rejected, 'allow') === 'application/json, text/plain',
  header(rejected, 'allow'));
check('415 带 Vary: Accept', header(rejected, 'vary')?.includes('accept'));
check('415 响应体自身是合法 JSON 且出口断言通过', verifyEgress(rejected).ok);
const rejClient = androidClient({ osMajor: 4, res: rejected });
check('客户端先看到 415，不再把响应体丢给解析器', rejClient.outcome === 'http-415');

// ---------- 场景 3：字符集统一 utf-8 + GBK 历史数据 ----------
section('场景 3：字符集 —— 出口统一 utf-8，3 万行 GBK 历史数据正确转码');
const gbkSamples = [
  Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]),                         // 中文
  Buffer.from([0xCD, 0xCB, 0xBF, 0xEE, 0xB3, 0xC9, 0xB9, 0xA6]), // 退款成功
  Buffer.from([0xC4, 0xFA, 0xB5, 0xC4, 0xB6, 0xA9, 0xB5, 0xA5, 0xD2, 0xD1, 0xB7, 0xA2, 0xBB, 0xF5]), // 您的订单已发货
];
const HISTORY_ROWS = 30000;
const legacyRows = Array.from({ length: HISTORY_ROWS }, (_, i) => ({
  id: i + 1,
  title: gbkSamples[i % gbkSamples.length],
}));
const t0 = process.hrtime.bigint();
const { rows: cleanRows, convertedFields } = convertLegacyRows(legacyRows, ['title']);
const convertMs = Number(process.hrtime.bigint() - t0) / 1e6;
check(`批量转换 ${HISTORY_ROWS} 行 GBK 数据（${convertMs.toFixed(1)}ms）`,
  convertedFields === HISTORY_ROWS && cleanRows.length === HISTORY_ROWS);
check('转换后中文正确', cleanRows[0].title === '中文' && cleanRows[1].title === '退款成功' && cleanRows[2].title === '您的订单已发货');

const charsetRes = buildResponse({ json: { rows: cleanRows.slice(0, 3) }, acceptEncoding: 'gzip' });
const charsetClient = JSON.parse(decodeResponse(charsetRes).toString('utf8'));
check('经统一出口（utf-8 + gzip）后客户端读到的中文不乱码',
  charsetClient.rows[0].title === '中文' && charsetClient.rows[1].title === '退款成功');
check('出口字节全部是合法 UTF-8', isValidUtf8(decodeResponse(charsetRes)));

// 旧链路证据：GBK 字节按 utf-8 解码必然出现替换符（乱码）
const mojibake = gbkSamples[1].toString('utf8');
check('旧写法（GBK 字节声明 utf-8）确实产生乱码替换符', mojibake.includes('�'), JSON.stringify(mojibake).slice(0, 40));
check('出口断言能拦住「GBK 字节 + utf-8 声明」',
  (() => {
    try {
      buildResponse({ body: gbkSamples[0], contentType: 'text/plain; charset=utf-8' });
      return false;
    } catch (e) {
      return /不是合法 UTF-8/.test(e.message);
    }
  })());

// ---------- 场景 4：gzip 与 Content-Length ----------
section('场景 4：压缩 —— Content-Length 必须跟随压缩产物，或走 chunked');
const big = {
  version: 'v2.3.1',
  rows: Array.from({ length: 600 }, (_, i) => ({
    id: i,
    name: `订单商品${i}`,
    note: '压缩链路长度一致性验证用的重复中文文本'.repeat(4),
  })),
};
const originalBytes = Buffer.from(JSON.stringify(big), 'utf8');
const gz = zlib.gzipSync(originalBytes);
check(`大响应原始 ${originalBytes.length} 字节，gzip 后 ${gz.length} 字节（约 ${(gz.length / originalBytes.length * 100).toFixed(1)}%）`,
  gz.length < originalBytes.length * 0.5);

const fixedCompressed = buildResponse({ json: big, acceptEncoding: 'gzip' });
check('压缩响应声明 Content-Encoding: gzip', header(fixedCompressed, 'content-encoding') === 'gzip');
check('Content-Length 等于压缩后实际字节数',
  header(fixedCompressed, 'content-length') === String(fixedCompressed.body.length),
  `declared=${header(fixedCompressed, 'content-length')} actual=${fixedCompressed.body.length}`);
check('长度断言通过（不再声明原长）', lengthMismatch(fixedCompressed.headers, fixedCompressed.body) === null);
check('出口全量断言通过', verifyEgress(fixedCompressed).ok);
// 客户端严格按 Content-Length 读取：恰好拿到完整 gzip，解压还原
const declaredLen = Number(header(fixedCompressed, 'content-length'));
const readByLength = fixedCompressed.body.subarray(0, declaredLen);
check('客户端按声明长度读取并 gunzip 还原完整 JSON',
  zlib.gunzipSync(readByLength).equals(originalBytes));

// 旧 bug：压缩了 body，Content-Length 仍是原长
const buggyCompressed = {
  headers: { 'content-encoding': 'gzip', 'content-length': String(originalBytes.length) },
  body: gz,
};
const mismatch = lengthMismatch(buggyCompressed.headers, buggyCompressed.body);
check('旧实现的长度不符被断言识别（声明原长 vs 压缩实长）',
  mismatch !== null && mismatch.declared === originalBytes.length && mismatch.actual === gz.length);

// chunked 备选路线
const chunkedRes = buildResponse({ json: big, acceptEncoding: 'gzip', chunked: true });
check('chunked 路线不声明 Content-Length', header(chunkedRes, 'content-length') === undefined);
check('chunked 路线声明 Transfer-Encoding: chunked', header(chunkedRes, 'transfer-encoding') === 'chunked');
check('chunked + gzip 出口断言通过', verifyEgress(chunkedRes).ok);
const chunkedClient = JSON.parse(decodeResponse(chunkedRes).toString('utf8'));
check('chunked 客户端去帧 + 解压后还原完整数据', chunkedClient.rows.length === 600);

// 阈值边界：1024 以下不压缩
const tiny = buildResponse({ json: { ok: 1 }, acceptEncoding: 'gzip' });
check('小于 1024 字节阈值不压缩且长度真实',
  header(tiny, 'content-encoding') === undefined &&
  header(tiny, 'content-length') === String(tiny.body.length));

// ---------- 场景 5：网关改写链路 ----------
section('场景 5：网关链路 —— 头经过改写/透传后不变量仍成立');
const throughGateway = gatewayForward(fixedCompressed);
check('网关透传后 Content-Length 与 body 仍一致', verifyEgress(throughGateway).ok);
check('网关追加 Via 且头名归一为小写', header(throughGateway, 'via')?.startsWith('1.1 feedback-gateway'));
const badGateway = gatewayRewriteContentType(errorRes, 'application/json; charset=utf-8');
const gwReport = verifyEgress(badGateway);
check('网关若把 text 分支的类型错改成 JSON，出口/校验能发现内容与声明不符',
  !gwReport.ok && gwReport.errors.some((e) => /不是合法 JSON/.test(e.message || e)));

// ---------- 汇总 ----------
console.log('\n===== 汇总 =====');
if (failures.length === 0) {
  console.log(`ALL CHECKS PASSED (${passed} 项检查全部通过)`);
  console.log('结论：类型与序列化一致、Accept 严格协商(415+Allow)、字符集出口统一 utf-8、');
  console.log('      压缩改写 Content-Length（或 chunked）—— 安卓/iOS 客户端不再因响应头错配闪退。');
  process.exit(0);
} else {
  console.log(`CHECKS FAILED: ${failures.length}/${passed + failures.length} 失败：${failures.join('；')}`);
  process.exit(1);
}
