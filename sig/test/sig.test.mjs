
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  signHeaders, splitSigs, shouldSkip, coverage, tooLong,
  percentEncode, compareBytes, parseQuery, canonicalParams,
  canonicalRequest, hmacSign, hmacVerify,
} from '../src/sig.mjs';

test('只签指定字段', () => {
  const s = signHeaders({ host: 'a', 'x-other': 'b' }, { include: ['host'] });
  assert.equal(s, 'host: a');
});
test('字段名小写化', () => {
  assert.ok(signHeaders({ Host: 'a' }, { include: ['host'] }).startsWith('host:'));
});
test('缺字段被跳过', () => {
  assert.equal(signHeaders({}, { include: ['host'] }), '');
});
test('值两端空白被裁掉', () => {
  assert.equal(signHeaders({ host: '  a  ' }, { include: ['host'] }), 'host: a');
});
test('按给定顺序拼接', () => {
  const s = signHeaders({ a: '1', b: '2' }, { include: ['b', 'a'] });
  assert.ok(s.indexOf('b:') < s.indexOf('a:'));
});
test('拆分多个签名', () => {
  assert.deepEqual(splitSigs('a, b'), ['a', 'b']);
});
test('空签名头返回空', () => {
  assert.deepEqual(splitSigs(''), []);
});
test('默认跳过的头', () => {
  assert.equal(shouldSkip('connection'), true);
});
test('可签的头不跳', () => {
  assert.equal(shouldSkip('host'), false);
});
test('覆盖完整', () => {
  assert.equal(coverage(['host', 'date']).complete, true);
});
test('缺关键头被发现', () => {
  assert.deepEqual(coverage(['host']).missing, ['date']);
});
test('签名过长', () => {
  assert.equal(tooLong('x'.repeat(5000)), true);
});
test('长度正常', () => {
  assert.equal(tooLong('abc'), false);
});

// ---- 规范化：库默认行为的三个坑，逐个钉死 ----

test('空格固定编码为 %20，不出现加号', () => {
  assert.equal(canonicalParams({ q: 'a b' }), 'q=a%20b');
});
test('原始串里的 %20 与解码后的对象得到同一结果', () => {
  assert.equal(canonicalParams('q=a%20b'), canonicalParams({ q: 'a b' }));
});
test('加号按 RFC3986 视为字面加号，编码成 %2B', () => {
  assert.equal(canonicalParams('q=a+b'), 'q=a%2Bb');
});
test('小写百分号十六进制被转成大写', () => {
  assert.equal(canonicalParams('q=%e4%b8%ad'), 'q=%E4%B8%AD');
});
test('中文按 UTF-8 字节大写编码', () => {
  assert.equal(percentEncode('中'), '%E4%B8%AD');
});
test('非保留字符不编码（含波浪号）', () => {
  assert.equal(percentEncode('a-z_A~.0'), 'a-z_A~.0');
});
test('按字节序排序而不是 locale 字典序：中文金标', () => {
  // 中=E4B8AD 文=E69687，字节序 中 在 前；若按拼音字典序则是 文(wen) 中(zhong)
  assert.equal(canonicalParams({ 中: '1', 文: '2' }), '%E4%B8%AD=1&%E6%96%87=2');
});
test('字节序比较器结果只取决于编码', () => {
  assert.equal(Math.sign(compareBytes('中', '文')),
    Math.sign('%E4%B8%AD'.localeCompare('%E6%96%87')));
  assert.ok(compareBytes('a', 'b') < 0);
  assert.equal(compareBytes('abc', 'abc'), 0);
});
test('同名参数保留多条并按编码值排序', () => {
  assert.equal(canonicalParams('a=2&a=1'), 'a=1&a=2');
});
test('原始参数顺序不影响结果（第二家合作方的坑）', () => {
  const a = canonicalParams('b=2&a=1&c=3');
  const b = canonicalParams('c=3&a=1&b=2');
  assert.equal(a, b);
  assert.equal(a, 'a=1&b=2&c=3');
});
test('parseQuery 解码键值并保留无值参数', () => {
  assert.deepEqual(parseQuery('a=1&flag'), [['a', '1'], ['flag', '']]);
});
test('对象、数组、原始串三种入参结果一致', () => {
  const expected = 'a=1&b=2';
  assert.equal(canonicalParams({ b: '2', a: '1' }), expected);
  assert.equal(canonicalParams([['b', '2'], ['a', '1']]), expected);
  assert.equal(canonicalParams('b=2&a=1'), expected);
});
test('规范化串四段结构：方法/路径/排序参数/原样请求体', () => {
  assert.equal(
    canonicalRequest('post', '/api/x', 'b=2&a=1', '{"k":1}'),
    'POST\n/api/x\na=1&b=2\n{"k":1}',
  );
});
test('方法被大写化、空参数与空体留空段', () => {
  assert.equal(canonicalRequest('get', '/p', null, null), 'GET\n/p\n\n');
});
test('请求体原样参与，不做任何编码', () => {
  const body = '{"q":"中 a"}';
  assert.ok(canonicalRequest('POST', '/p', {}, body).endsWith(`\n${body}`));
});
test('幂等：同一段原文算两次得到同一个规范化串', () => {
  const inputs = ['b=2&a=1', { 文: 'x', 中: 'y' }, 'q=a%20b&z=%e4%b8%ad'];
  for (const q of inputs) {
    assert.equal(canonicalRequest('POST', '/p', q, 'body'),
      canonicalRequest('POST', '/p', q, 'body'));
  }
});
test('HMAC 签名可验回，错误签名被拒', () => {
  const c = canonicalRequest('GET', '/p', { a: '1' }, '');
  const sig = hmacSign('secret', c);
  assert.equal(hmacVerify('secret', c, sig), true);
  assert.equal(hmacVerify('secret', c, 'deadbeef'), false);
});
test('跨「库默认行为」的等价输入产出同一签名', () => {
  // 一边按对象签、一边按原始 query 签，只要语义相同，签名必须一致
  const sig1 = hmacSign('k', canonicalRequest('GET', '/p', { q: 'a b' }, ''));
  const sig2 = hmacSign('k', canonicalRequest('GET', '/p', 'q=a%20b', ''));
  assert.equal(sig1, sig2);
});
