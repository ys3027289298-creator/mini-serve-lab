
// multipart 修复的扩展自检：引号/裸值边界、大小写无关取头、部分数量上限、
// 纯表单反例、重放确定性，以及一条真实 HTTP 服务的「同一份请求重试两次」端到端用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import {
  DEFAULT_MAX_PARTS,
  MultipartLimitError,
  boundaryOf,
  getHeader,
  contentTypeOf,
  boundaryFromHeaders,
  splitParts,
  classify,
  parseMultipartRequest,
  parseFormRequest,
  parseUrlEncoded,
} from '../src/multipart.mjs';

const sha256 = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

// 用显式 CRLF 帧构造 multipart 请求体：sections = [{ headerLines: string[], content: string }]
function buildBody(boundary, sections) {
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

function fieldSection(name, value) {
  return { headerLines: [`Content-Disposition: form-data; name="${name}"`], content: value };
}
function fileSection(name, filename, content, type = 'text/plain') {
  return {
    headerLines: [
      `Content-Disposition: form-data; name="${name}"; filename="${filename}"`,
      `Content-Type: ${type}`,
    ],
    content,
  };
}

const INCIDENT_BOUNDARY = '----mpIncident2026';
const incidentBody = () =>
  buildBody(INCIDENT_BOUNDARY, [
    fieldSection('order', 'ORD-2026-1206'),
    fileSection('file', 'report.txt', 'hello-upload'),
  ]);
const incidentContentType = `multipart/form-data; boundary="${INCIDENT_BOUNDARY}"`;

// ---------- 边界提取：引号与裸值兼容 ----------

test('边界：裸值写法', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary=abc'), 'abc');
});

test('边界：带引号写法去掉外层引号', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary="a b"'), 'a b');
  assert.equal(boundaryOf(`multipart/form-data; boundary="${INCIDENT_BOUNDARY}"`), INCIDENT_BOUNDARY);
});

test('边界：参数名大小写不敏感且容忍等号两侧空白', () => {
  assert.equal(boundaryOf('multipart/form-data; Boundary = "X"'), 'X');
  assert.equal(boundaryOf('multipart/form-data; BOUNDARY=abc'), 'abc');
});

test('边界：引号内转义与分号正确还原', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary="a\\"b"'), 'a"b');
  assert.equal(boundaryOf('multipart/form-data; boundary="a;b"'), 'a;b');
  assert.equal(boundaryOf('multipart/form-data; boundary="x"; charset=utf-8'), 'x');
  assert.equal(boundaryOf('multipart/form-data; boundary=abc; charset=utf-8'), 'abc');
});

test('边界：空值返回空串，参数缺失返回 null', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary=""'), '');
  assert.equal(boundaryOf('multipart/form-data; boundary='), '');
  assert.equal(boundaryOf('application/json'), null);
  assert.equal(boundaryOf(null), null);
  assert.equal(boundaryOf(undefined), null);
  assert.equal(boundaryOf(''), null);
});

test('边界：未闭合引号的不可控输入宽松兜底', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary="oops'), 'oops');
});

test('边界：旧的引号不兼容正则在事故请求上取空（回归对照）', () => {
  // 题述旧写法：正则只处理不带引号的裸 token。
  const legacy = (ct) => /boundary=([A-Za-z0-9_'+,\-./:=?]+)/i.exec(String(ct ?? ''))?.[1] ?? '';
  const extracted = legacy(incidentContentType);
  assert.equal(extracted, ''); // 带引号时解析出来是空
  assert.deepEqual(splitParts(incidentBody(), extracted), []); // 空边界什么都切不出
  // 新实现同一请求切出两段。
  assert.equal(splitParts(incidentBody(), boundaryOf(incidentContentType)).length, 2);
});

// ---------- 请求头：大小写无关查找 ----------

test('取头：普通对象任意大小写键都能命中', () => {
  assert.equal(getHeader({ 'content-type': 'lower' }, 'Content-Type'), 'lower');
  assert.equal(getHeader({ 'Content-Type': 'Title' }, 'content-type'), 'Title');
  assert.equal(getHeader({ 'CONTENT-TYPE': 'UPPER' }, 'content-type'), 'UPPER');
  assert.equal(contentTypeOf({ 'Content-Type': incidentContentType }), incidentContentType);
  assert.equal(boundaryFromHeaders({ 'Content-Type': incidentContentType }), INCIDENT_BOUNDARY);
});

test('取头：支持 Headers / Map / 二元组数组', () => {
  assert.equal(getHeader(new Headers({ 'Content-Type': 'h' }), 'content-type'), 'h');
  assert.equal(getHeader(new Map([['Content-Type', 'm']]), 'content-type'), 'm');
  assert.equal(getHeader([['Content-Type', 'a']], 'content-type'), 'a');
  assert.equal(getHeader({ 'X-Other': '1' }, 'content-type'), null);
  assert.equal(getHeader(null, 'content-type'), null);
});

test('取头：事故根因对照——直接按小写按键下标在代理改大小写后取不到', () => {
  // 代理把请求头名改成首字母大写后，旧代码 headers['content-type'] 得到 undefined。
  const proxiedHeaders = { 'Content-Type': incidentContentType };
  assert.equal(proxiedHeaders['content-type'], undefined); // 旧写法失效
  assert.equal(proxiedHeaders['Content-Type'], incidentContentType); // 只有恰好同大小写才命中
  // 新写法大小写无关，与代理如何改写无关。
  assert.equal(getHeader(proxiedHeaders, 'content-type'), incidentContentType);
  assert.equal(boundaryFromHeaders(proxiedHeaders), INCIDENT_BOUNDARY);
});

// ---------- 端到端解析：事故形态 ----------

test('事故请求：Title-Case 头 + 引号边界一次解析出字段与文件', () => {
  const r = parseMultipartRequest({ headers: { 'Content-Type': incidentContentType }, body: incidentBody() });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'parsed');
  assert.equal(r.kind, 'multipart');
  assert.equal(r.boundary, INCIDENT_BOUNDARY);
  assert.equal(r.partCount, 2);
  assert.equal(r.fields.order, 'ORD-2026-1206');
  assert.deepEqual(r.files, [{ name: 'file', filename: 'report.txt', type: 'text/plain', size: 12 }]);
});

test('事故请求：Buffer  body 与字符串 body 结果一致', () => {
  const headers = { 'Content-Type': incidentContentType };
  const asString = parseMultipartRequest({ headers, body: incidentBody() });
  const asBuffer = parseMultipartRequest({ headers, body: Buffer.from(incidentBody(), 'utf8') });
  assert.deepEqual(asBuffer, asString);
});

test('确定性：同一份请求重放两次结果深相等且哈希一致', () => {
  const headers = { 'Content-Type': incidentContentType };
  const r1 = parseMultipartRequest({ headers, body: incidentBody() });
  const r2 = parseMultipartRequest({ headers: { ...headers }, body: incidentBody() });
  assert.deepEqual(r2, r1);
  assert.equal(sha256(r2), sha256(r1));
  // 第三次：换一个等价的头容器（Map）仍然得到同一解析结果。
  const r3 = parseMultipartRequest({ headers: new Map([['Content-Type', incidentContentType]]), body: incidentBody() });
  assert.deepEqual({ ...r3, contentType: r3.contentType }, r1);
  assert.equal(r3.boundary, r1.boundary);
  assert.equal(r3.fields.order, r1.fields.order);
});

test('矩阵：4 种头名大小写 × 3 种引号写法全部解析且可重放', () => {
  const keys = ['content-type', 'Content-Type', 'CONTENT-TYPE', 'Content-type'];
  const styles = [
    [`"${INCIDENT_BOUNDARY}"`, INCIDENT_BOUNDARY],
    [INCIDENT_BOUNDARY, INCIDENT_BOUNDARY],
    ['"a b boundary"', 'a b boundary'],
  ];
  for (const key of keys) {
    for (const [headerValue, real] of styles) {
      const ct = `multipart/form-data; boundary=${headerValue}`;
      const body = buildBody(real, [fieldSection('k', 'v'), fileSection('f', 'n.txt', 'xyz')]);
      const r1 = parseMultipartRequest({ headers: { [key]: ct }, body });
      const r2 = parseMultipartRequest({ headers: { [key]: ct }, body });
      assert.equal(r1.ok, true, `${key} / ${headerValue} -> ${r1.reason}`);
      assert.equal(r1.boundary, real);
      assert.equal(r1.partCount, 2);
      assert.deepEqual(r2, r1);
    }
  }
});

test('协议入口 parseFormRequest 对 multipart 与 urlencoded 正确分流', () => {
  const mp = parseFormRequest({ headers: { 'Content-Type': incidentContentType }, body: incidentBody() });
  assert.equal(mp.kind, 'multipart');
  assert.equal(mp.files.length, 1);
  const url = parseFormRequest({
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'a=1&b=' + encodeURIComponent('含 空格&符号'),
  });
  assert.equal(url.kind, 'urlencoded');
  assert.equal(url.fields.a, '1');
  assert.equal(url.fields.b, '含 空格&符号');
  assert.deepEqual(url.files, []);
  assert.equal(parseUrlEncoded('x=1&y=2').y, '2');
  const json = parseFormRequest({ headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(json.ok, false);
  assert.equal(json.reason, 'unsupported_form_content_type');
});

// ---------- 反例：纯表单不能走进文件分支 ----------

test('反例：urlencoded 纯表单在 multipart 入口被明确拒绝为 not_multipart', () => {
  const body = 'name=zhangsan&age=28';
  const r = parseMultipartRequest({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_multipart');
  assert.deepEqual(r.files, []);
});

test('反例：只有字段的 multipart 表单 files 为空、字段全部识别', () => {
  const body = buildBody('formonly', [fieldSection('title', '一周总结'), fieldSection('tags', 'a,b,c')]);
  const r = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary="formonly"' }, body });
  assert.equal(r.ok, true);
  assert.equal(r.partCount, 2);
  assert.deepEqual(r.files, []);
  assert.equal(r.fields.title, '一周总结');
  assert.equal(r.fields.tags, 'a,b,c');
  // classify 直接契约：无 filename 的段永远是字段。
  const parts = splitParts(body, boundaryOf('multipart/form-data; boundary="formonly"'));
  assert.deepEqual(classify(parts).files, []);
});

test('错误路径：缺 Content-Type / multipart 无边界', () => {
  assert.equal(parseMultipartRequest({ headers: {}, body: incidentBody() }).reason, 'missing_content_type');
  const noB = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data' }, body: incidentBody() });
  assert.equal(noB.reason, 'boundary_unavailable');
  const emptyB = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=""' }, body: incidentBody() });
  assert.equal(emptyB.reason, 'boundary_unavailable');
});

// ---------- 部分数量上限 ----------

test('上限：默认常量为 100，恰好 100 段放行、101 段拒绝', () => {
  assert.equal(DEFAULT_MAX_PARTS, 100);
  const body100 = buildBody('cap', Array.from({ length: 100 }, (_, i) => fieldSection(`f${i}`, `v${i}`)));
  const ok100 = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=cap' }, body: body100 });
  assert.equal(ok100.ok, true);
  assert.equal(ok100.partCount, 100);

  const body101 = buildBody('cap', Array.from({ length: 101 }, (_, i) => fieldSection(`f${i}`, `v${i}`)));
  const over = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=cap' }, body: body101 });
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'too_many_parts');
  assert.equal(over.maxParts, 100);
  assert.equal(over.partCount, 101);
});

test('上限：splitParts 超限时抛带 code/count 的 MultipartLimitError', () => {
  const body3 = buildBody('cap', [fieldSection('a', '1'), fieldSection('b', '2'), fieldSection('c', '3')]);
  assert.throws(
    () => splitParts(body3, 'cap', { maxParts: 2 }),
    (err) => err instanceof MultipartLimitError && err.code === 'TOO_MANY_PARTS' && err.count === 3 && err.maxParts === 2,
  );
  // 入口把异常转成结构化结果，不抛出。
  const r = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=cap' }, body: body3 }, { maxParts: 2 });
  assert.equal(r.reason, 'too_many_parts');
  assert.equal(r.maxParts, 2);
});

test('大小限制仍生效：单文件超限指出名字、总量超限拒绝', () => {
  const body = buildBody('lim', [fileSection('big', 'big.bin', 'x'.repeat(2000))]);
  const r = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=lim' }, body }, { maxFile: 100, maxTotal: 4096 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'limits_exceeded');
  assert.deepEqual(r.limits.over, ['big']);
  const ok = parseMultipartRequest({ headers: { 'Content-Type': 'multipart/form-data; boundary=lim' }, body: incidentBody() }, { maxFile: 1024, maxTotal: 4096 });
  assert.equal(ok.ok, true);
  assert.equal(ok.limits.ok, true);
});

// ---------- 真实 HTTP：同一请求重试两次，服务端解析结果一致 ----------

test('HTTP 端到端：带引号边界的上传请求重试两次都成功且结果相同', async () => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const quotedSeen = String(req.headers['content-type'] || '').includes('"');
      const r = parseMultipartRequest({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        quotedHeaderSeen: quotedSeen,
        ok: r.ok,
        reason: r.reason,
        boundary: r.boundary,
        partCount: r.partCount,
        fields: r.fields,
        files: r.files,
        hash: sha256(r),
      }));
    });
    req.on('error', () => {
      res.writeHead(500);
      res.end('server error');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const postOnce = () =>
      new Promise((resolve, reject) => {
        const payload = incidentBody();
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/upload',
            method: 'POST',
            headers: {
              // 客户端按事故形态发送带引号的 boundary
              'Content-Type': incidentContentType,
              'Content-Length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });

    const first = await postOnce();
    const retry = await postOnce(); // 同一份文件/同一请求重试
    assert.equal(first.status, 200);
    assert.equal(retry.status, 200);
    assert.equal(first.json.quotedHeaderSeen, true);
    assert.equal(first.json.ok, true, JSON.stringify(first.json));
    assert.equal(first.json.boundary, INCIDENT_BOUNDARY);
    assert.equal(first.json.partCount, 2);
    assert.equal(first.json.fields.order, 'ORD-2026-1206');
    assert.equal(first.json.files[0].filename, 'report.txt');
    assert.deepEqual(retry.json, first.json, '重试请求必须给出与首次完全相同的解析结果');
    assert.equal(retry.json.hash, first.json.hash);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
