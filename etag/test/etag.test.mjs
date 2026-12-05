
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strongEtag, weakEtag, isWeak, notModified, preconditionFailed } from '../src/etag.mjs';

test('同内容同 etag', () => {
  assert.equal(strongEtag('abc'), strongEtag('abc'));
});
test('内容变则 etag 变', () => {
  assert.notEqual(strongEtag('abc'), strongEtag('abd'));
});
test('etag 带双引号', () => {
  assert.ok(strongEtag('x').startsWith('"'));
});

test('加弱标记', () => {
  assert.ok(weakEtag('"a"').startsWith('W/'));
});
test('已弱则不重复加', () => {
  assert.equal(weakEtag('W/"a"'), 'W/"a"');
});
test('识别弱标记', () => {
  assert.equal(isWeak('W/"a"'), true);
  assert.equal(isWeak('"a"'), false);
});

test('etag 相同返回未修改', () => {
  assert.equal(notModified('"a"', '"a"'), true);
});
test('etag 不同返回已修改', () => {
  assert.equal(notModified('"a"', '"b"'), false);
});
test('弱比较能命中', () => {
  assert.equal(notModified('W/"a"', '"a"'), true);
});
test('星号匹配任意', () => {
  assert.equal(notModified('*', '"z"'), true);
});
test('多个 etag 任一命中', () => {
  assert.equal(notModified('"x", "a"', '"a"'), true);
});
test('缺头不命中', () => {
  assert.equal(notModified(null, '"a"'), false);
});

test('If-Match 一致放行', () => {
  assert.equal(preconditionFailed('"a"', '"a"'), false);
});
test('If-Match 不一致拒绝', () => {
  assert.equal(preconditionFailed('"x"', '"a"'), true);
});
test('星号不拒绝', () => {
  assert.equal(preconditionFailed('*', '"a"'), false);
});
test('缺头不拒绝', () => {
  assert.equal(preconditionFailed(null, '"a"'), false);
});
