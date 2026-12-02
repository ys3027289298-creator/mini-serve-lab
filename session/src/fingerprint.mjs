
// 设备指纹：硬件特征 + 安装实例随机标识
//
// 故障模型（题目复盘）：旧实现只用「设备型号 + 系统版本」做指纹，同型号同版本
// 的两台手机硬件特征完全相同，指纹被算成同一个，于是新手机被认成旧手机、
// 旧手机的登录态/信任设备仍然有效。
//
// 正确身份式：
//   设备身份 = 硬件特征(model, osVersion, ...) + 安装实例标识 installId
// installId 在 App 首次启动时随机生成一次，持久化在安装存储里；
// 同一次安装的后续启动都读同一个值，只有卸载重装（存储被清空）才重新生成。
// 标识位数由「同型号设备的可能数量」按碰撞概率定出，而不是拍一个常数。

import { createHash, randomBytes } from 'node:crypto';

// 确定性伪随机（仅用于可复现的仿真/测试；生产生成 installId 用 node:crypto）
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 把硬件特征归一化成稳定字符串：键排序、值去空白、小写化型号/版本。
// 只认调用方显式给出的字段，不读任何易变状态（电量、IP、时区偏移等）。
export function canonicalHardware(hardware = {}) {
  const entries = Object.entries(hardware)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => [String(k).trim().toLowerCase(), String(v).trim().toLowerCase()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([k, v]) => `${k}=${v}`).join('&');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 旧版指纹（题目里的错误实现）：只有硬件特征。保留它作为对照与反例测试。
export function hardwareFingerprint(hardware) {
  return `hw_${sha256Hex(`hardware|${canonicalHardware(hardware)}`).slice(0, 32)}`;
}

// 正确指纹：硬件特征 + 安装实例标识，二者缺一不可。
export function deviceFingerprint({ hardware = {}, installId } = {}) {
  if (!installId) throw new Error('deviceFingerprint: installId 不能为空（安装实例标识是指纹的必要组成）');
  const hw = canonicalHardware(hardware);
  return `dev_${sha256Hex(`devicefp_v1|${hw}|inst=${installId}`).slice(0, 32)}`;
}

// 生成 b 位随机标识的十六进制串（按字节取整，多余高位掩码掉，保证取值空间 < 2^bits）。
export function generateInstallId({ bits = 128, rng } = {}) {
  if (!Number.isInteger(bits) || bits < 8) throw new RangeError('bits 必须是 >= 8 的整数');
  const byteCount = Math.ceil(bits / 8);
  let bytes;
  if (rng) {
    bytes = Buffer.alloc(byteCount);
    for (let i = 0; i < byteCount; i++) bytes[i] = Math.floor(rng() * 256);
  } else {
    bytes = randomBytes(byteCount);
  }
  if (bits % 8 !== 0) {
    // 十六进制串按大端排列，byte[0] 是最高位字节；砍掉它的高 (8 - bits%8) 位，
    // 使整个标识的取值空间严格落在 [0, 2^bits)。
    const keepLowBits = (1 << (bits % 8)) - 1;
    bytes[0] = bytes[0] & keepLowBits;
  }
  return bytes.toString('hex');
}

// 内存 KV 存储（语义对齐 localStorage / 应用安装沙箱里的持久化文件）。
export function createMemoryInstallStorage(initial = new Map()) {
  const map = initial instanceof Map ? new Map(initial) : new Map(Object.entries(initial));
  return {
    get(key) { return map.has(key) ? map.get(key) : undefined; },
    set(key, value) { map.set(key, value); },
    delete(key) { return map.delete(key); },
    _map: map,
  };
}

export const INSTALL_ID_STORAGE_KEY = 'device.installInstanceId.v1';

// 首次启动生成并持久化；之后每次启动读到同一个；存储被清空（重装）才会重新生成。
// 返回 { installId, created }，created 表示本次是否新生成。
export function loadOrCreateInstallIdentity({
  bits = 128,
  storage = createMemoryInstallStorage(),
  key = INSTALL_ID_STORAGE_KEY,
  rng,
} = {}) {
  const existing = storage.get(key);
  if (typeof existing === 'string' && existing.length > 0) {
    return { installId: existing, created: false };
  }
  const installId = generateInstallId({ bits, rng });
  storage.set(key, installId);
  return { installId, created: true };
}

// 生日碰撞概率：n 个标识在 2^bits 空间里，任意两个撞车的概率（近似式，误差远小于两成）。
export function collisionProbabilityAnyPair(nDevices, bits) {
  if (nDevices < 2) return 0;
  const space = 2 ** bits;
  // P(至少一对碰撞) ≈ 1 - exp(-n(n-1)/(2*space))
  return 1 - Math.exp(-(nDevices * (nDevices - 1)) / (2 * space));
}

// 单台新设备与已有 n 个标识相撞的概率（逐个比对口径）：≈ n / 2^bits。
export function collisionProbabilityNewJoin(nExisting, bits) {
  if (nExisting <= 0) return 0;
  return Math.min(1, nExisting / 2 ** bits);
}

// 按「同型号设备的可能数量」定标识位数。
// criterion='any-pair'（默认）：保证这 N 台同型号设备里任意两台 installId 不撞的
//   概率 >= 1-risk，解 n(n-1)/(2*2^b) <= risk；
// criterion='new-join'：保证一台新装机与已有 N 台撞 id 的概率 <= risk，解 N/2^b <= risk。
// 返回最小理论位数与向上取整到字节后的可实现位数。
export function installBitsForPopulation(nDevices, { risk = 1e-9, criterion = 'any-pair' } = {}) {
  if (!Number.isFinite(nDevices) || nDevices < 1) throw new RangeError('nDevices 必须是 >= 1 的数');
  if (!(risk > 0 && risk < 1)) throw new RangeError('risk 必须在 (0,1)');
  let minBits;
  let formula;
  if (criterion === 'any-pair') {
    if (nDevices === 1) minBits = 8;
    else minBits = Math.ceil(Math.log2((nDevices * (nDevices - 1)) / (2 * risk)));
    formula = `b >= ceil(log2(N(N-1)/(2*risk))) = ${minBits}`;
  } else if (criterion === 'new-join') {
    minBits = Math.max(8, Math.ceil(Math.log2(nDevices / risk)));
    formula = `b >= ceil(log2(N/risk)) = ${minBits}`;
  } else {
    throw new RangeError(`未知 criterion: ${criterion}`);
  }
  const byteBits = Math.ceil(minBits / 8) * 8;
  const atMin = criterion === 'any-pair'
    ? collisionProbabilityAnyPair(nDevices, minBits)
    : collisionProbabilityNewJoin(nDevices, minBits);
  return {
    nDevices, risk, criterion, formula,
    minBits: Math.max(8, minBits),
    byteBits,
    recommendedBits: 128, // 工程默认：UUIDv4/16 字节，对任何可想象的同型号种群都绰绰有余
    collisionAtMinBits: atMin,
    collisionAtRecommended: collisionProbabilityAnyPair(nDevices, 128),
  };
}

// 设备登记表：把指纹映射到设备记录，支撑「可信设备 / 每用户设备数」策略。
export function createDeviceRegistry({ now = () => Date.now() } = {}) {
  const byFingerprint = new Map();
  return {
    // 登记或刷新一台设备；同一指纹视为同一台安装实例。
    register({ userId, hardware, installId, meta = {} }) {
      const fp = deviceFingerprint({ hardware, installId });
      const existing = byFingerprint.get(fp);
      if (existing) {
        existing.lastSeenAt = now();
        existing.meta = { ...existing.meta, ...meta };
        return { fingerprint: fp, device: existing, isNew: false };
      }
      const rec = {
        fingerprint: fp,
        userId,
        hardware: { ...hardware },
        installId,
        firstSeenAt: now(),
        lastSeenAt: now(),
        meta: { ...meta },
      };
      byFingerprint.set(fp, rec);
      return { fingerprint: fp, device: rec, isNew: true };
    },
    identify({ hardware, installId }) {
      const fp = deviceFingerprint({ hardware, installId });
      return byFingerprint.get(fp) ?? null;
    },
    get(fingerprint) { return byFingerprint.get(fingerprint) ?? null; },
    devicesOfUser(userId) {
      return [...byFingerprint.values()].filter((d) => d.userId === userId);
    },
    size() { return byFingerprint.size; },
  };
}
