
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, retired, notice, header } from '../src/sunset.mjs';

test('版本相同为零', () => {
  assert.equal(compare('1.2', '1.2'), 0);
});
test('低版本为负', () => {
  assert.equal(compare('1.2', '1.10'), -1);
});
test('高版本为正', () => {
  assert.equal(compare('2.0', '1.9'), 1);
});
test('缺位补零', () => {
  assert.equal(compare('1', '1.0'), 0);
});
test('未声明下线不拒', () => {
  assert.equal(retired({}, 0).retired, false);
});
test('下线时间到了就拒', () => {
  assert.equal(retired({ retireAt: 100 }, 200).retired, true);
});
test('剩余时间为正', () => {
  assert.equal(retired({ retireAt: 300 }, 100).left, 200);
});
test('剩余超过九十天不提醒', () => {
  assert.equal(notice({ retireAt: 200 * 86400000 }, 0).notice, false);
});
test('临期要提醒', () => {
  assert.equal(notice({ retireAt: 10 * 86400000 }, 0).notice, true);
});
test('七天内是紧急', () => {
  assert.equal(notice({ retireAt: 3 * 86400000 }, 0).level, 'urgent');
});
test('已下线不再提醒', () => {
  assert.equal(notice({ retireAt: 1 }, 100).reason, 'already');
});
test('头部带废弃标记', () => {
  assert.equal(header({ retireAt: 0 }).Deprecation, 'true');
});
