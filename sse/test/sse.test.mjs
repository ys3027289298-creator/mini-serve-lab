
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatEvent, parseLastEventId, since, heartbeat, shouldDrop } from '../src/sse.mjs';

test('基本事件格式', () => {
  const s = formatEvent({ data: 'hi' });
  assert.ok(s.startsWith('data: hi'));
  assert.ok(s.endsWith('\n\n'));
});
test('带 id 与事件名', () => {
  const s = formatEvent({ id: 7, event: 'update', data: 'x' });
  assert.ok(s.includes('id: 7'));
  assert.ok(s.includes('event: update'));
});
test('多行数据逐行加前缀', () => {
  const s = formatEvent({ data: 'a\nb' });
  assert.ok(s.includes('data: a\ndata: b'));
});
test('空 header 返回 null', () => {
  assert.equal(parseLastEventId(''), null);
});
test('有值原样返回', () => {
  assert.equal(parseLastEventId('42'), '42');
});
test('从上次 id 之后续推', () => {
  const evs = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.deepEqual(since(evs, '2').map((e) => e.id), [3]);
});
test('无 lastId 全推', () => {
  assert.equal(since([{ id: 1 }], null).length, 1);
});
test('找不到 id 全推', () => {
  assert.equal(since([{ id: 1 }], '9').length, 1);
});
test('到心跳间隔要发', () => {
  assert.equal(heartbeat(1000, 3000, 1000), true);
});
test('未到间隔不发', () => {
  assert.equal(heartbeat(1000, 1500, 1000), false);
});
test('缓冲超限要断开', () => {
  assert.equal(shouldDrop(150), true);
});
test('缓冲未超限保持', () => {
  assert.equal(shouldDrop(10), false);
});
