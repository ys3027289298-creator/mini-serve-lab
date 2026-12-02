
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalHardware,
  hardwareFingerprint,
  deviceFingerprint,
  generateInstallId,
  createMemoryInstallStorage,
  loadOrCreateInstallIdentity,
  installBitsForPopulation,
  collisionProbabilityAnyPair,
  collisionProbabilityNewJoin,
  createDeviceRegistry,
  mulberry32,
} from '../src/fingerprint.mjs';

test('硬件特征规范化：键序无关、大小写/空白归一', () => {
  const a = canonicalHardware({ model: 'PhoneX', osVersion: '17.2' });
  const b = canonicalHardware({ osVersion: ' 17.2 ', model: 'phonex' });
  assert.equal(a, b);
  assert.match(a, /model=phonex/);
  assert.match(a, /osversion=17\.2/);
});

test('同一硬件 + 同一安装标识 → 同一指纹', () => {
  const fp1 = deviceFingerprint({ hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: 'inst-abc' });
  const fp2 = deviceFingerprint({ hardware: { osVersion: '17.2', model: 'PhoneX' }, installId: 'inst-abc' });
  assert.equal(fp1, fp2);
  assert.match(fp1, /^dev_[0-9a-f]{32}$/);
});

test('同型号同版本、不同安装实例 → 不同指纹（修复核心）', () => {
  const hw = { model: 'PhoneX', osVersion: '17.2' };
  const fpA = deviceFingerprint({ hardware: hw, installId: 'install-A-random' });
  const fpB = deviceFingerprint({ hardware: hw, installId: 'install-B-random' });
  assert.notEqual(fpA, fpB);
  // 旧实现（只有硬件）把两台判成一台——题目里的 bug 被复现
  assert.equal(hardwareFingerprint(hw), hardwareFingerprint(hw));
  assert.equal(new Set([hardwareFingerprint(hw), hardwareFingerprint(hw)]).size, 1);
});

test('硬件不同（型号或系统版本）即使安装标识相同也区分', () => {
  const inst = 'same-install';
  assert.notEqual(
    deviceFingerprint({ hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: inst }),
    deviceFingerprint({ hardware: { model: 'PhoneX', osVersion: '18.0' }, installId: inst }),
  );
  assert.notEqual(
    deviceFingerprint({ hardware: { model: 'PhoneX', osVersion: '17.2' }, installId: inst }),
    deviceFingerprint({ hardware: { model: 'PhoneY', osVersion: '17.2' }, installId: inst }),
  );
});

test('deviceFingerprint 缺少 installId 直接抛错（组成不可省）', () => {
  assert.throws(() => deviceFingerprint({ hardware: { model: 'X' } }), /installId/);
});

test('安装标识首次启动生成并持久化，之后复用；换存储（重装）才重新生成', () => {
  const storage = createMemoryInstallStorage();
  const first = loadOrCreateInstallIdentity({ storage, rng: mulberry32(1) });
  assert.equal(first.created, true);
  assert.match(first.installId, /^[0-9a-f]{32}$/); // 128 bit = 16 字节 = 32 hex
  const second = loadOrCreateInstallIdentity({ storage, rng: mulberry32(2) });
  assert.equal(second.created, false);
  assert.equal(second.installId, first.installId); // 同一次安装的后续启动读到同一值

  // 重装 = 安装存储被清空
  const reinstalled = loadOrCreateInstallIdentity({ storage: createMemoryInstallStorage(), rng: mulberry32(3) });
  assert.equal(reinstalled.created, true);
  assert.notEqual(reinstalled.installId, first.installId);
});

test('注入种子 rng 时标识生成确定可复现', () => {
  const a = generateInstallId({ bits: 128, rng: mulberry32(42) });
  const b = generateInstallId({ bits: 128, rng: mulberry32(42) });
  assert.equal(a, b);
  assert.equal(a.length, 32);
});

test('非字节对齐位数被掩码到 2^bits 空间内', () => {
  // bits=76 → 10 字节；高 4 位必须为 0，首字节 <= 0x0f
  for (let seed = 1; seed <= 20; seed++) {
    const id = generateInstallId({ bits: 76, rng: mulberry32(seed) });
    assert.equal(id.length, 20);
    assert.ok(parseInt(id.slice(0, 2), 16) <= 0x0f, `首字节高位未掩码: ${id}`);
    const value = BigInt('0x' + id);
    assert.ok(value < 2n ** 76n);
  }
});

test('位数规划：N=1e6、risk=1e-9 的任意对碰撞口径约需 69 bit', () => {
  const plan = installBitsForPopulation(1_000_000, { risk: 1e-9, criterion: 'any-pair' });
  assert.ok(plan.minBits >= 68 && plan.minBits <= 70, `minBits=${plan.minBits}`); // 理论值 68.8 → 69
  assert.equal(plan.byteBits, 72);
  assert.ok(plan.collisionAtMinBits <= 1e-9 * 1.5); // 取整/近似口径留余量
  // 工程默认 128 bit 下碰撞概率远低于风险
  assert.ok(plan.collisionAtRecommended < 1e-20);
  assert.equal(collisionProbabilityAnyPair(1_000_000, 128), plan.collisionAtRecommended);
});

test('位数规划：新加入口径 N/risk', () => {
  const plan = installBitsForPopulation(1_000_000, { risk: 1e-9, criterion: 'new-join' });
  assert.ok(plan.minBits >= 49 && plan.minBits <= 51); // log2(1e15) ≈ 49.8
  assert.ok(collisionProbabilityNewJoin(1_000_000, 50) <= 1e-9);
});

test('参数非法时抛错', () => {
  assert.throws(() => installBitsForPopulation(0));
  assert.throws(() => installBitsForPopulation(10, { risk: 0 }));
  assert.throws(() => installBitsForPopulation(10, { criterion: 'bogus' }));
  assert.throws(() => generateInstallId({ bits: 4 }));
});

test('设备登记表：同指纹视为同一设备，不同安装实例登记为不同设备', () => {
  const reg = createDeviceRegistry();
  const hw = { model: 'PhoneX', osVersion: '17.2' };
  const a = reg.register({ userId: 'u1', hardware: hw, installId: 'inst-A' });
  const b = reg.register({ userId: 'u1', hardware: hw, installId: 'inst-A' }); // 同设备再上线
  assert.equal(a.isNew, true);
  assert.equal(b.isNew, false);
  const c = reg.register({ userId: 'u1', hardware: hw, installId: 'inst-B' }); // 同型号第二台
  assert.equal(c.isNew, true);
  assert.equal(reg.size(), 2);
  assert.equal(reg.devicesOfUser('u1').length, 2);
  assert.ok(reg.identify({ hardware: hw, installId: 'inst-B' }));
  assert.equal(reg.identify({ hardware: hw, installId: 'nope' }), null);
});
