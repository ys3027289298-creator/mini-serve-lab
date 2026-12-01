
// 池大小与租期的确定化计算：同样的输入永远给出同样的两个数。

// 池大小由数据库连接上限定，不按各实例独立拍：
//   每实例 = floor((dbMax - opsReserve) / instances)
// opsReserve 预留给运维/迁移等带外连接。
export function poolSize({ dbMax, instances, opsReserve = 2 } = {}) {
  if (!Number.isInteger(dbMax) || dbMax <= 0) throw new RangeError('dbMax must be a positive integer');
  if (!Number.isInteger(instances) || instances <= 0) throw new RangeError('instances must be a positive integer');
  if (!Number.isInteger(opsReserve) || opsReserve < 0 || opsReserve >= dbMax) {
    throw new RangeError('opsReserve must be an integer in [0, dbMax)');
  }
  const size = Math.floor((dbMax - opsReserve) / instances);
  if (size < 1) {
    // 每实例不足一个连接是配置错误；静默给 1 会重新突破数据库上限
    throw new RangeError(`dbMax ${dbMax} cannot give ${instances} instances one connection each after reserving ${opsReserve}`);
  }
  return size;
}

// 租期按事务级耗时（一个事务从借出到归还的总时长）的百分位定，
// 不是单条语句的耗时——否则长事务必然被误杀。
//   lease = ceil(percentile(txDurations, p) * headroom)
// 短租期回收快但误杀正常慢事务，长租期假性耗尽拖得久；
// 默认 p99 + 20% 余量是这个取舍的折中。
export function leaseMs(txDurations, { p = 0.99, headroom = 1.2 } = {}) {
  if (!Array.isArray(txDurations) || txDurations.length === 0) throw new RangeError('txDurations must be a non-empty array');
  if (!(p > 0 && p <= 1)) throw new RangeError('p must be in (0, 1]');
  if (!(headroom >= 1)) throw new RangeError('headroom must be >= 1');
  const sorted = [...txDurations].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return Math.ceil(sorted[idx] * headroom);
}
