
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundaryOf, splitParts, classify, checkLimits } from '../src/multipart.mjs';

test('取未加引号的边界', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary=abc'), 'abc');
});
test('取带引号的边界', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary="a b"'), 'a b');
});
test('非多部分返回 null', () => {
  assert.equal(boundaryOf('application/json'), null);
});

const body = '--X\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--X\r\nContent-Disposition: form-data; name="f"; filename="x.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--X--';
test('切出两段', () => {
  assert.equal(splitParts(body, 'X').length, 2);
});
test('字段识别', () => {
  const { fields } = classify(splitParts(body, 'X'));
  assert.equal(fields.a, '1');
});
test('文件识别', () => {
  const { files } = classify(splitParts(body, 'X'));
  assert.equal(files[0].filename, 'x.txt');
  assert.equal(files[0].type, 'text/plain');
});
test('文件大小', () => {
  const { files } = classify(splitParts(body, 'X'));
  assert.equal(files[0].size, 5);
});
test('无边界返回空', () => {
  assert.deepEqual(splitParts(body, null), []);
});
test('限制内通过', () => {
  const c = classify(splitParts(body, 'X'));
  assert.equal(checkLimits(c).ok, true);
});
test('单文件超限指出名字', () => {
  const c = { fields: {}, files: [{ name: 'big', size: 2000 }] };
  assert.deepEqual(checkLimits(c, { maxFile: 100 }).over, ['big']);
});
test('总量超限拒绝', () => {
  const c = { fields: {}, files: [{ name: 'a', size: 60 }, { name: 'b', size: 60 }] };
  assert.equal(checkLimits(c, { maxFile: 100, maxTotal: 100 }).ok, false);
});
