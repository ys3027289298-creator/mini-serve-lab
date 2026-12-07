
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldUpgrade, fallback, negotiate, closeOld } from '../src/upgrade.mjs';

test('带升级标记且协议受支持', () => {
  assert.equal(shouldUpgrade({ connection: 'upgrade', upgrade: 'websocket' }).upgrade, true);
});
test('缺升级标记被拒', () => {
  assert.equal(shouldUpgrade({ upgrade: 'websocket' }).reason, 'no_upgrade_token');
});
test('不支持的协议被拒', () => {
  assert.equal(shouldUpgrade({ connection: 'Upgrade', upgrade: 'ftp' }).reason, 'unsupported_protocol');
});
test('返回协议名', () => {
  assert.equal(shouldUpgrade({ connection: 'upgrade', upgrade: 'h2c' }).protocol, 'h2c');
});
test('成功升级', () => {
  assert.equal(fallback({ ok: true, protocol: 'h2c' }).protocol, 'h2c');
});
test('失败回退到旧协议', () => {
  assert.equal(fallback({ ok: false }).protocol, 'http/1.1');
});
test('回退标记降级', () => {
  assert.equal(fallback({ ok: false }).degraded, true);
});
test('客户端为空用服务端版本', () => {
  assert.equal(negotiate('', '2').version, '2');
});
test('客户端不高于服务端', () => {
  assert.equal(negotiate('1.1', '2').version, '1.1');
});
test('客户端过高则降级', () => {
  assert.equal(negotiate('3', '2').downgraded, true);
});
test('统计需关闭的连接', () => {
  assert.equal(closeOld([{ upgraded: true }, { upgraded: false }]).closed, 1);
});
