
// 请求合并：同期请求去重、结果共享、错误传播
//
// 事故修复后的完整分层：
//   key.mjs   —— 按查询 AST 自动生成键，合并键/缓存键共用同一份构造逻辑
//   reuse.mjs —— 等待关系全量留痕、正向/反向反查、按排查窗口保留
//   本文件    —— 原始合并器（保持基线行为）+ 事故修复版查询合并器
//     * 键覆盖 AST 中全部区分性字段（含租户），跨租户不再串结果
//     * 合并层再次强制租户一致校验（纵深防御，不靠接口入口单点校验）
//     * 每个等待者独立留痕并记录复用了哪个发起请求，可反查
//     * 超时区分发起者/等待者：发起者超时按重试策略重发；
//       等待者用自己的预算等待，超时直接返回，不触发真实请求
//     * 领导者最终失败时，等待者各自独立重试一次，不再一律吃广播错误

import {
  buildQueryKey,
  canonicalStringify,
  keyOfParts,
  extractTenant,
} from './key.mjs';
import { createReuseIndex } from './reuse.mjs';
import { isRetryable } from '../../retry/src/retry.mjs';

export {
  buildQueryKey,
  queryKey,
  keyFromQuery,
  canonicalStringify,
  keyOfParts,
  astFromParams,
  toQueryAst,
  parseQueryString,
  collectDiscriminants,
  extractTenant,
  queryNode,
  andNode,
  orNode,
  notNode,
  cmpNode,
  KEY_SEP,
  DEFAULT_TENANT_FIELDS,
} from './key.mjs';
export { createReuseIndex, toTrailEntries } from './reuse.mjs';

// ---------- 错误类型：超时必须能区分发起者与等待者 ----------
export class CoalesceTimeoutError extends Error {
  constructor({ role = 'waiter', phase = 'wait', key = null, timeoutMs = 0, attempt = null } = {}) {
    super(
      `[coalesce:${role}${phase ? `/${phase}` : ''}] 超时 ${timeoutMs}ms` +
        `${attempt != null ? `（第 ${attempt} 次尝试）` : ''}，key=${key}`
    );
    this.name = 'CoalesceTimeoutError';
    this.code = 'COALESCE_TIMEOUT';
    this.role = role; // 'leader' | 'waiter'
    this.phase = phase; // 'leader-attempt' | 'wait' | 'waiter-retry'
    this.key = key;
    this.timeoutMs = timeoutMs;
    this.attempt = attempt;
  }
}

export class TenantIsolationError extends Error {
  constructor({ key = null, leaderId = null, waiterId = null, expected = null, actual = null } = {}) {
    super(`合并层租户隔离校验失败：同一合并键 ${key} 上租户不一致（leader=${expected}，joiner=${actual}）`);
    this.name = 'TenantIsolationError';
    this.code = 'TENANT_MISMATCH';
    this.key = key;
    this.leaderId = leaderId;
    this.waiterId = waiterId;
    this.expectedTenant = expected;
    this.actualTenant = actual;
  }
}

// 给 Promise 套一个独立截止时间；超时以 CoalesceTimeoutError 拒绝。
// 每个调用方各自计时——等待者的预算从它自己到达合并层开始算，
// 不再共享发起者那个已经走过一段的超时。
function withDeadline(promise, ms, meta) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return Promise.resolve(promise);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CoalesceTimeoutError({ ...meta, timeoutMs: ms })), ms);
  });
  const source = Promise.resolve(promise);
  // 超时后底层请求晚到的拒绝也要有处理者，避免 unhandledRejection
  source.catch(() => {});
  return Promise.race([source, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

// 发起者的失败是否值得重试：发起者超时一定重试；
// 其余按 retry 模块的可重试判定（网络错误默认重试，5xx/429/408 重试，4xx 不重试）
function leaderShouldRetry(err) {
  if (err instanceof CoalesceTimeoutError && err.role === 'leader') return true;
  return isRetryable(err);
}

function normalizeTenant(t) {
  if (t == null) return null;
  if (typeof t === 'object') {
    if (t.value === undefined) return null;
    return { field: t.field ?? 'tenantId', value: t.value };
  }
  return { field: 'tenantId', value: t };
}
function tenantSignature(t) {
  const n = normalizeTenant(t);
  return n ? canonicalStringify(n.value) : null;
}

let idSeq = 0;
function genRequestId() {
  idSeq += 1;
  return `req_${Date.now().toString(36)}_${idSeq}_${Math.random().toString(36).slice(2, 8)}`;
}

// 原始合并器：同一个键的并发请求只真发一次，其余等同一个结果
export function createCoalescer() {
  const inflight = new Map();
  let calls = 0;
  return {
    // 同一个键的并发请求只真发一次，其余等同一个结果
    async run(key, fn) {
      if (inflight.has(key)) return inflight.get(key);
      calls++;
      const p = (async () => {
        try { return await fn(); }
        finally { inflight.delete(key); }
      })();
      inflight.set(key, p);
      return p;
    },
    get calls() { return calls; },
    get size() { return inflight.size; },
  };
}

// 批量合并：一小段时间内到达的请求合成一次批量查询
export function createBatcher(fn, { windowMs = 10, now = () => Date.now() } = {}) {
  let batch = [];
  let timer = null;
  return {
    add(key) {
      return new Promise((resolve, reject) => {
        batch.push({ key, resolve, reject });
        if (timer === null) {
          timer = setTimeout(async () => {
            const items = batch;
            batch = []; timer = null;
            try {
              const map = await fn(items.map((x) => x.key));
              for (const it of items) {
                if (map.has(it.key)) it.resolve(map.get(it.key));
                else it.reject(new Error('missing:' + it.key));
              }
            } catch (e) {
              for (const it of items) it.reject(e);
            }
          }, windowMs);
        }
      });
    },
    get pending() { return batch.length; },
  };
}

// 键的构造（兼容旧入口）：只有参数完全一样才能合并，顺序不同要先排序。
// 内部已切换到 AST 规范引擎：递归排序所有对象键，嵌套参数不会被白名单 replacer 丢掉。
export function keyOf(parts) {
  return keyOfParts(parts);
}

// 事故修复版查询合并器。
//
// spec 字段：
//   id?                请求 id（缺省自动生成；排障反查用，建议上游透传）
//   api                接口名，如 'GET /api/orders'（键的第一维度）
//   query              查询参数对象或查询 AST（键由 AST 自动生成，覆盖全部区分字段）
//   key?               低级入口：直接给键（此时仍做租户校验）；生产路径请用 api+query
//   tenant?            显式租户（来自鉴权上下文）；缺省从 query 的租户字段提取
//   fn(ctx)            真实请求，仅发起者/失败后的等待者自重试会调用
//   timeoutMs?         本请求的等待/尝试预算（下面三个更细的超时缺省时回退到它）
//   leaderTimeoutMs?   发起者单次真实尝试的超时（默认 30s）
//   waiterTimeoutMs?   等待者等共享结果的独立预算（默认 30s，从到达时刻起算）
//   waiterRetryTimeoutMs? 等待者自重试的超时（默认 30s）
//   leaderAttempts?    发起者尝试次数（默认 2 = 首发 + 超时/可重试失败后重试一次）
//   waiterRetry?       领导者失败后等待者是否各自独立重试一次（默认 true）
//   onTenantMismatch?  合并层租户不一致时 'isolate'（默认，独立执行并记违规）| 'reject'（抛 TenantIsolationError）
//   retentionMs?/investigationWindowMs? 复用关系保留期（由排查窗口定）
//   logger?            函数(entry) 或带 record(entry) 的对象（如 createTrail()），每个请求事件都推送
//   now?/sleep?        时钟与退避睡眠注入（测试用）
export function createQueryCoalescer(options = {}) {
  const {
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    reuse = createReuseIndex({
      retentionMs: options.retentionMs,
      investigationWindowMs: options.investigationWindowMs,
      now,
    }),
    logger = null,
    tenantFields,
    tenantGuard = true,
    onTenantMismatch = 'isolate',
    leaderAttempts = 2,
    leaderTimeoutMs = 30_000,
    waiterTimeoutMs = 30_000,
    waiterRetry = true,
    waiterRetryTimeoutMs = 30_000,
    backoffBase = 1,
    backoffFactor = 2,
    backoffCap = 50,
  } = options;

  const groups = new Map();
  const stats = {
    requests: 0,
    leaders: 0,
    waiters: 0,
    isolated: 0,
    sharedHits: 0,
    leaderAttemptCalls: 0,
    leaderRetries: 0,
    waiterRetries: 0,
    leaderTimeouts: 0,
    waiterTimeouts: 0,
    tenantViolations: 0,
  };

  function emit(entry) {
    if (!logger) return;
    try {
      if (typeof logger === 'function') logger(entry);
      else if (typeof logger.record === 'function') logger.record(entry);
    } catch {
      // 日志失败绝不影响合并主链路
    }
  }

  function backoffMs(attempt) {
    return Math.min(backoffCap, backoffBase * Math.pow(backoffFactor, attempt));
  }

  // 发起者驱动：单次尝试超时 + 可重试错误重试（首发之外最多 leaderAttempts-1 次）
  async function driveLeader(spec, ctx) {
    const attempts = Math.max(1, spec.leaderAttempts ?? leaderAttempts);
    const perMs = spec.leaderTimeoutMs ?? spec.timeoutMs ?? leaderTimeoutMs;
    let lastErr;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      stats.leaderAttemptCalls += 1;
      if (attempt > 1) {
        stats.leaderRetries += 1;
        reuse.mark(ctx.id, { outcome: 'leader-retry', attempt });
        emit({ ...ctx.base, event: 'leader-retry', role: 'leader', attempt, key: ctx.key });
        await sleep(backoffMs(attempt - 2));
      }
      try {
        const value = await withDeadline(
          Promise.resolve().then(() => spec.fn({ attempt, role: 'leader', api: ctx.api, key: ctx.key, tenant: ctx.tenant })),
          perMs,
          { role: 'leader', phase: 'leader-attempt', key: ctx.key, attempt }
        );
        reuse.mark(ctx.id, { outcome: 'shared', attempts: attempt });
        emit({ ...ctx.base, event: 'leader-success', role: 'leader', outcome: 'ok', attempts: attempt });
        return value;
      } catch (err) {
        lastErr = err;
        if (err instanceof CoalesceTimeoutError) stats.leaderTimeouts += 1;
        const canRetry = attempt < attempts && leaderShouldRetry(err);
        reuse.mark(ctx.id, { outcome: canRetry ? 'leader-attempt-retrying' : 'leader-failed', error: err.message, attempt });
        emit({ ...ctx.base, event: 'leader-error', role: 'leader', error: err.message, retryable: canRetry, attempt });
        if (!canRetry) throw err;
      }
    }
    throw lastErr;
  }

  // 租户不一致的兜底执行：不进入任何合并组，用发起者语义独立跑一次
  async function driveIsolated(spec, ctx) {
    stats.isolated += 1;
    const ms = spec.leaderTimeoutMs ?? spec.timeoutMs ?? leaderTimeoutMs;
    try {
      const value = await withDeadline(
        Promise.resolve().then(() => spec.fn({ attempt: 1, role: 'isolated', api: ctx.api, key: ctx.key, tenant: ctx.tenant })),
        ms,
        { role: 'leader', phase: 'isolated', key: ctx.key }
      );
      reuse.mark(ctx.id, { outcome: 'isolated-ok' });
      emit({ ...ctx.base, event: 'isolated-success', role: 'isolated', outcome: 'ok' });
      return value;
    } catch (err) {
      reuse.mark(ctx.id, { outcome: 'isolated-failed', error: err.message });
      emit({ ...ctx.base, event: 'isolated-error', role: 'isolated', error: err.message });
      throw err;
    }
  }

  async function run(spec = {}) {
    stats.requests += 1;
    const id = spec.id ?? genRequestId();
    const api = spec.api ?? spec.interface ?? 'unknown';
    const tenant = normalizeTenant(spec.tenant ?? extractTenant(spec.query ?? {}, { fields: tenantFields }));
    const key = spec.key ?? buildQueryKey(api, spec.query ?? {});
    const base = {
      id,
      api,
      key,
      tenant: tenantSignature(tenant),
      traceId: spec.traceId ?? null,
      at: now(),
    };

    // 每个请求先落一条独立记录——等待者不再只存在于发起者的日志里
    reuse.recordRequest({ ...base, role: 'pending', outcome: 'arrived' });
    emit({ ...base, event: 'arrived', role: 'pending' });

    const group = groups.get(key);
    if (!group) {
      // ---- 发起者：选举为该键的真实请求 ----
      stats.leaders += 1;
      reuse.mark(id, { role: 'leader', outcome: 'waiting-downstream' });
      emit({ ...base, event: 'leader-elected', role: 'leader' });

      const g = { key, api, leaderId: id, tenant, promise: null };
      groups.set(key, g);
      const ctx = { id, api, key, tenant, base };
      const leaderPromise = driveLeader(spec, ctx);
      g.promise = leaderPromise;
      // 结束即摘组：之后到达的同键请求开启新一轮合并
      leaderPromise.finally(() => groups.delete(key)).catch(() => {});
      return leaderPromise;
    }

    // ---- 等待者：先做合并层自己的租户校验（入口校验不能替代这一层） ----
    stats.waiters += 1;
    if (tenantGuard && group.tenant && tenant && tenantSignature(group.tenant) !== tenantSignature(tenant)) {
      stats.tenantViolations += 1;
      const violation = {
        key, api,
        leaderId: group.leaderId, waiterId: id,
        expected: tenantSignature(group.tenant), actual: tenantSignature(tenant),
      };
      reuse.recordViolation(violation);
      reuse.mark(id, { role: 'isolated', outcome: 'tenant-mismatch' });
      emit({ ...base, event: 'tenant-mismatch', role: 'isolated', ...violation });
      if (onTenantMismatch === 'reject') {
        throw new TenantIsolationError(violation);
      }
      return driveIsolated(spec, { id, api, key, tenant, base });
    }

    // 登记复用关系 + 反向索引，供排障从发起者反查所有受影响等待者。
    // 时间戳由台账按它自己的时钟盖章（保留期判定必须与写入同一时钟），
    // 合并器不传入外部 at，避免注入不同时钟时保留期误清。
    reuse.recordReuse({ leaderId: group.leaderId, waiterId: id, key, api });
    reuse.mark(id, { role: 'waiter', leaderId: group.leaderId, outcome: 'waiting' });
    emit({ ...base, event: 'waiter-joined', role: 'waiter', reuseOf: group.leaderId });

    const waitMs = spec.waiterTimeoutMs ?? spec.timeoutMs ?? waiterTimeoutMs;
    try {
      const value = await withDeadline(group.promise, waitMs, { role: 'waiter', phase: 'wait', key });
      stats.sharedHits += 1;
      reuse.mark(id, { outcome: 'shared' });
      emit({ ...base, event: 'waiter-shared', role: 'waiter', reuseOf: group.leaderId, outcome: 'shared' });
      return value;
    } catch (err) {
      // 等待者自己的预算先到：直接把超时返回给调用方，不重试、不发真实请求
      if (err instanceof CoalesceTimeoutError && err.role === 'waiter') {
        stats.waiterTimeouts += 1;
        reuse.mark(id, { outcome: 'waiter-timeout', error: err.message });
        emit({ ...base, event: 'waiter-timeout', role: 'waiter', reuseOf: group.leaderId, error: err.message });
        throw err;
      }

      // 领导者已最终失败：不再把错误一律广播给等待者，
      // 每个等待者用自己的参数独立重试一次（其参数本可能成功）
      reuse.mark(id, { outcome: 'leader-failed', error: err.message });
      emit({ ...base, event: 'leader-failed-for-waiter', role: 'waiter', reuseOf: group.leaderId, error: err.message });

      if (spec.waiterRetry ?? waiterRetry) {
        stats.waiterRetries += 1;
        const retryMs = spec.waiterRetryTimeoutMs ?? spec.timeoutMs ?? waiterRetryTimeoutMs;
        try {
          const value = await withDeadline(
            Promise.resolve().then(() => spec.fn({ attempt: 1, role: 'waiter-retry', api, key, tenant })),
            retryMs,
            { role: 'waiter', phase: 'waiter-retry', key }
          );
          reuse.mark(id, { outcome: 'waiter-retry-ok', retried: true });
          emit({ ...base, event: 'waiter-retry-success', role: 'waiter', reuseOf: group.leaderId, outcome: 'ok' });
          return value;
        } catch (retryErr) {
          reuse.mark(id, { outcome: 'waiter-retry-failed', error: retryErr.message });
          emit({ ...base, event: 'waiter-retry-error', role: 'waiter', reuseOf: group.leaderId, error: retryErr.message });
          throw retryErr;
        }
      }
      throw err;
    }
  }

  return {
    run,
    runQuery: run,
    // 复用台账（留痕 / 反查 / 保留期）
    reuse,
    // 从发起请求 id 反查所有复用它的等待者
    reusedBy: (leaderId) => reuse.reusedBy(leaderId),
    reusedFrom: (waiterId) => reuse.reusedFrom(waiterId),
    violations: () => reuse.violations(),
    groups: () => groups.size,
    get stats() {
      return { ...stats, inflightGroups: groups.size };
    },
  };
}
