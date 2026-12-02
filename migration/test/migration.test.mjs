
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMigrator } from '../src/migration.mjs';

function mk() {
  const log = [];
  const m = createMigrator();
  m.add(() => log.push('up1'), () => log.push('down1'));
  m.add(() => log.push('up2'), () => log.push('down2'));
  m.add(() => log.push('up3'), () => log.push('down3'));
  return { m, log };
}

test('升到目标版本', () => {
  const { m, log } = mk();
  assert.equal(m.upTo(2).ok, true);
  assert.equal(m.version, 2);
  assert.deepEqual(log, ['up1', 'up2']);
});
test('已在该版本不重复施加', () => {
  const { m, log } = mk();
  m.upTo(2);
  m.upTo(2);
  assert.deepEqual(log, ['up1', 'up2']);
});
test('降级执行 down', () => {
  const { m, log } = mk();
  m.upTo(3);
  m.downTo(1);
  assert.deepEqual(log.slice(3), ['down3', 'down2']);
});
test('降级到当前版本无操作', () => {
  const { m } = mk();
  m.upTo(2);
  assert.deepEqual(m.downTo(2).ran, []);
});
test('直接降级被拒', () => {
  const { m } = mk();
  m.upTo(2);
  assert.equal(m.downTo(1).ok, true);
});
test('缺步骤报错', () => {
  const m = createMigrator();
  assert.equal(m.upTo(1).reason, 'missing_step');
});
test('无 down 函数不能降', () => {
  const m = createMigrator();
  m.add(() => {}, null);
  m.upTo(1);
  assert.equal(m.downTo(0).reason, 'no_down');
});
test('锁互斥', () => {
  const m = createMigrator();
  assert.equal(m.tryLock('a').ok, true);
  assert.equal(m.tryLock('b').holder, 'a');
});
test('非持有者释放失败', () => {
  const m = createMigrator();
  m.tryLock('a');
  assert.equal(m.release('b'), false);
});
test('持有者释放后他人可拿', () => {
  const m = createMigrator();
  m.tryLock('a');
  m.release('a');
  assert.equal(m.tryLock('b').ok, true);
});
test('历史记录有方向', () => {
  const { m } = mk();
  m.upTo(2); m.downTo(1);
  assert.deepEqual(m.history().map((h) => h.dir), ['up', 'up', 'down']);
});
