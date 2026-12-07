
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIFIED_CHARSET, LEGACY_ENCODING,
  decodeLegacy, decodeGbk, encodeUtf8, isValidUtf8,
  convertLegacyRow, convertLegacyRows, declaredCharset,
} from '../src/charset.mjs';

// 手工固定的 GBK 字节（不依赖任何第三方编码库）
const GBK_ZHONGWEN = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]);            // 中文
const GBK_ORDER = Buffer.from([0xB6, 0xA9, 0xB5, 0xA5]);               // 订单
const GBK_REFUND = Buffer.from([0xCD, 0xCB, 0xBF, 0xEE, 0xB3, 0xC9, 0xB9, 0xA6]); // 退款成功
const GBK_LONG = Buffer.from([0xC4, 0xFA, 0xB5, 0xC4, 0xB6, 0xA9, 0xB5, 0xA5, 0xD2, 0xD1, 0xB7, 0xA2, 0xBB, 0xF5]); // 您的订单已发货

test('统一字符集常量是 utf-8', () => {
  assert.equal(UNIFIED_CHARSET, 'utf-8');
  assert.equal(LEGACY_ENCODING, 'gbk');
});

test('GBK 字节按 gbk 解码成中文', () => {
  assert.equal(decodeGbk(GBK_ZHONGWEN), '中文');
  assert.equal(decodeGbk(GBK_ORDER), '订单');
  assert.equal(decodeGbk(GBK_REFUND), '退款成功');
  assert.equal(decodeLegacy(GBK_LONG, 'gb18030'), '您的订单已发货');
});

test('latin1/binary 字符串形态的历史字段也能还原', () => {
  // 数据库驱动按 latin1 取回时，字符串码元就是 GBK 原始字节
  const binary = GBK_ZHONGWEN.toString('latin1');
  assert.equal(decodeLegacy(binary, 'gbk'), '中文');
});

test('空值安全', () => {
  assert.equal(decodeGbk(null), '');
  assert.equal(decodeGbk(undefined), '');
  assert.equal(convertLegacyRow(null, ['title']).title, undefined);
});

test('出口编码统一为 utf-8 字节', () => {
  const bytes = encodeUtf8('中文');
  assert.deepEqual(bytes, Buffer.from([0xE4, 0xB8, 0xAD, 0xE6, 0x96, 0x87]));
  assert.ok(isValidUtf8(bytes));
});

test('GBK 字节不是合法 utf-8（旧代码直接写出就会乱码）', () => {
  assert.equal(isValidUtf8(GBK_ZHONGWEN), false);
  assert.equal(isValidUtf8(Buffer.from('正常 utf-8', 'utf8')), true);
});

test('转换单行：指定字段转码，其余字段保留且不改原行', () => {
  const row = { id: 7, title: GBK_REFUND, status: 'paid', meta: { n: 1 } };
  const converted = convertLegacyRow(row, ['title']);
  assert.equal(converted.title, '退款成功');
  assert.equal(converted.id, 7);
  assert.equal(converted.status, 'paid');
  assert.deepEqual(converted.meta, { n: 1 });
  // 原行不动（不可变）
  assert.ok(Buffer.isBuffer(row.title));
});

test('批量转换整表并统计字段数', () => {
  const rows = [
    { id: 1, title: GBK_ZHONGWEN, body: GBK_LONG },
    { id: 2, title: GBK_ORDER },
    { id: 3, title: '已经是字符串' },
  ];
  const { rows: out, convertedFields } = convertLegacyRows(rows, ['title', 'body']);
  assert.equal(out[0].title, '中文');
  assert.equal(out[0].body, '您的订单已发货');
  assert.equal(out[1].title, '订单');
  assert.equal(out[2].title, '已经是字符串');
  assert.equal(convertedFields, 4); // 3 个 GBK 字段值 + 第 3 行字符串也算经过转换入口
  assert.notEqual(out[0], rows[0]);
});

test('三万行历史数据批量转换正确且可用同一入口', () => {
  const rows = Array.from({ length: 30000 }, (_, i) => ({
    id: i + 1,
    title: i % 2 === 0 ? GBK_ZHONGWEN : GBK_ORDER,
  }));
  const { rows: out, convertedFields } = convertLegacyRows(rows, ['title']);
  assert.equal(convertedFields, 30000);
  assert.equal(out.length, 30000);
  assert.equal(out[0].title, '中文');
  assert.equal(out[1].title, '订单');
  assert.equal(out[29999].title, '订单');
  // 转换后的字符串再走出口 utf-8 编码，全部合法
  assert.ok(out.every((r) => isValidUtf8(encodeUtf8(r.title))));
});

test('从 Content-Type 取 charset', () => {
  assert.equal(declaredCharset('application/json; charset=utf-8'), 'utf-8');
  assert.equal(declaredCharset('text/plain; charset=GBK'), 'gbk');
  assert.equal(declaredCharset('application/json'), null);
});
