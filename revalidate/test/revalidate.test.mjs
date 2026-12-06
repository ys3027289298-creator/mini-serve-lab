
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { etagMatch, modifiedSince, notModified, canUseRange } from '../src/revalidate.mjs';

test('etag 一致', () => {
  assert.equal(etagMatch('"a"', '"a"'), true);
});
test('etag 不一致', () => {
  assert.equal(etagMatch('"a"', '"b"'), false);
});
test('星号匹配任意', () => {
  assert.equal(etagMatch('*', '"x"'), true);
});
test('弱前缀被忽略', () => {
  assert.equal(etagMatch('W/"a"', '"a"'), true);
});
test('列表里任一命中', () => {
  assert.equal(etagMatch('"x", "a"', '"a"'), true);
});
test('修改时间早于请求时间', () => {
  assert.equal(modifiedSince('Wed, 01 Jan 2026 10:00:00 GMT', 'Wed, 01 Jan 2026 09:00:00 GMT'), true);
});
test('修改时间晚于请求时间', () => {
  assert.equal(modifiedSince('Wed, 01 Jan 2026 09:00:00 GMT', 'Wed, 01 Jan 2026 10:00:00 GMT'), false);
});
test('非法日期不算命中', () => {
  assert.equal(modifiedSince('abc', 'def'), false);
});
test('etag 命中返回 304', () => {
  assert.equal(notModified({ 'if-none-match': '"a"' }, { etag: '"a"' }).status, 304);
});
test('日期命中返回 304', () => {
  const r = notModified({ 'if-modified-since': 'Wed, 01 Jan 2026 10:00:00 GMT' },
    { lastModified: 'Wed, 01 Jan 2026 09:00:00 GMT' });
  assert.equal(r.by, 'date');
});
test('都不命中返回 200', () => {
  assert.equal(notModified({}, {}).status, 200);
});
test('弱校验不能用于范围请求', () => {
  assert.equal(canUseRange('W/"a"').reason, 'weak');
});
test('强校验可以用于范围请求', () => {
  assert.equal(canUseRange('"a"').ok, true);
});
