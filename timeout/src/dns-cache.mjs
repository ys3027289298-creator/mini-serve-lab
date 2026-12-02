// 确定性 DNS 缓存 + 后台刷新策略。
// 刷新周期默认由 TTL 按 0.75 推出且严格短于 TTL；时间通过 now 注入，测试不依赖真实定时器。

import { deriveDnsRefreshMs } from './governance.mjs';

export class DnsCache {
  /**
   * @param {object} options
   * @param {number} [options.ttlMs=60000] 记录的缓存时间（TTL）
   * @param {number} [options.refreshMs] 后台刷新周期；默认 TTL*0.75，必须 < ttlMs
   * @param {() => number} [options.now=() => Date.now()] 可注入虚拟时钟
   * @param {(host: string) => Promise<string[]>|string[]} options.resolve 实际域名解析
   */
  constructor({
    ttlMs = 60_000,
    refreshMs,
    now = () => Date.now(),
    resolve,
  } = {}) {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be a positive integer');
    if (typeof resolve !== 'function') throw new TypeError('resolve must be a function');
    this.ttlMs = ttlMs;
    this.refreshMs = refreshMs ?? deriveDnsRefreshMs({ ttlMs });
    if (!Number.isInteger(this.refreshMs) || this.refreshMs <= 0 || this.refreshMs >= this.ttlMs) {
      throw new RangeError('refreshMs must be a positive integer strictly shorter than ttlMs');
    }
    this.now = now;
    this.resolve = resolve;
    this.entries = new Map();
    this.stats = {
      lookups: 0,
      hits: 0,
      misses: 0,
      refreshes: 0,
      refreshFailures: 0,
      backgroundRefreshes: 0,
    };
  }

  isFresh(entry, at = this.now()) {
    return Boolean(entry) && Number.isFinite(entry.expiresAt) && at < entry.expiresAt;
  }

  async resolveHost(host, { background = false } = {}) {
    const records = await this.resolve(host);
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`DNS resolve returned no records for ${host}`);
    }
    const at = this.now();
    this.entries.set(host, {
      host,
      records: [...records],
      resolvedAt: at,
      expiresAt: at + this.ttlMs,
    });
    if (background) this.stats.backgroundRefreshes += 1;
    return [...records];
  }

  // 启动时预解析，避免第一批请求承担冷启动解析。
  async preload(hosts) {
    if (!Array.isArray(hosts) || hosts.length === 0) throw new RangeError('hosts must be a non-empty array');
    const out = new Map();
    for (const host of hosts) out.set(host, await this.resolveHost(host));
    return out;
  }

  async lookup(host) {
    this.stats.lookups += 1;
    const entry = this.entries.get(host);
    if (this.isFresh(entry)) {
      this.stats.hits += 1;
      return [...entry.records];
    }
    this.stats.misses += 1;
    return this.resolveHost(host);
  }

  // 后台刷新单个主机；失败时保留旧记录并计数，不把刷新异常变成请求路径异常。
  async refresh(host) {
    const previous = this.entries.get(host);
    try {
      const records = await this.resolveHost(host, { background: true });
      this.stats.refreshes += 1;
      return records;
    } catch (error) {
      this.stats.refreshFailures += 1;
      if (previous) this.entries.set(host, { ...previous, lastRefreshError: error.message });
      throw error;
    }
  }

  // 返回已经到达“刷新周期”且仍在 TTL 内的主机；调用方用虚拟时钟或真实 setInterval 周期触发。
  dueHosts(at = this.now()) {
    const due = [];
    for (const [host, entry] of this.entries) {
      const refreshAt = entry.resolvedAt + this.refreshMs;
      if (at >= refreshAt && at < entry.expiresAt) due.push(host);
    }
    return due;
  }

  async tick() {
    const hosts = this.dueHosts();
    const refreshed = [];
    for (const host of hosts) refreshed.push({ host, records: await this.refresh(host) });
    return refreshed;
  }
}
