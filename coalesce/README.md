# coalesce

请求合并：同期相同请求只真发一次、结果共享；事故修复版进一步提供
**AST 自动键（含租户全维度）**、**合并/缓存共用键构造**、**等待关系留痕与反查**、
**发起者/等待者区分的超时语义**、**领导者失败后等待者自重试一次**、
**合并层租户隔离守卫**。

`node --test` 跑全部自检（仓库根执行 `npm test`）。
`node coalesce/verify.mjs` 跑事故链硬断言并生成 `verification-results.json`。
设计推导见 [`INCIDENT-FIX-DESIGN.md`](./INCIDENT-FIX-DESIGN.md)。

## 快速使用

```js
import { createQueryCoalescer, buildQueryKey } from './src/coalesce.mjs';

const coalescer = createQueryCoalescer({
  retentionMs: 30 * 24 * 3600 * 1000, // 复用关系保留期 = 排查窗口
  // logger: (e) => auditLog.write(e),  // 或直接传 createTrail() 实例
});

// 同一个 api + 同一份查询（含 tenantId）的并发调用只真发一次
const orders = await coalescer.run({
  id: 'req-001',                 // 可选，建议透传上游请求 id
  api: 'GET /api/orders',
  query: { tenantId: 't1', userId: 'u1', status: 'paid', page: 1 },
  tenant: 't1',                   // 可选；缺省从 query 的租户字段提取
  waiterTimeoutMs: 2000,          // 等待者自己的预算（从到达起算）
  leaderTimeoutMs: 3000,          // 发起者单次尝试超时
  leaderAttempts: 2,              // 发起者超时/可重试失败后重试一次
  waiterRetry: true,              // 领导者最终失败后，等待者各自独立重试一次
  fn: (ctx) => fetchOrdersFromDb(ctx),
});

// 排障反查：从一次真实请求找到所有复用它的等待者
coalescer.reusedBy('req-001'); // -> [{ id:'req-002', role:'waiter', leaderId:'req-001', ... }]
coalescer.reusedFrom('req-002'); // -> req-001 的记录
```

## 键：按查询 AST 自动生成（合并键与缓存键唯一来源）

```js
import { buildQueryKey, collectDiscriminants } from './src/key.mjs';

buildQueryKey('GET /api/orders', { tenantId: 't1', userId: 'u1' });
// -> "GET /api/orders\u001f{\"kind\":\"query\",\"where\":{...整棵 AST 的规范串...}}"

collectDiscriminants({ tenantId: 't1', filter: { status: 'paid' } });
// -> ['filter.status', 'tenantId']  —— 自动遍历，不靠人工列举
```

- 查询输入支持参数对象、手写 AST（`queryNode/andNode/orNode/notNode/cmpNode`）、查询串。
- 对象键递归排序（键序无关），数组保序；函数/BigInt 等不可序列化值直接抛错（fail closed）。
- `cache` 模块的 `cache.getQuery(api, query, loader)` 内部调用同一个 `buildQueryKey`，
  保证合并键与缓存键逐字节一致。

## 导出

- `createCoalescer()`：原始低级合并器，`run(key, fn)`，`calls`/`size`。行为与基线一致。
- `createBatcher(fn, { windowMs })`：小时间窗批量合并。
- `keyOf(parts)`：旧键入口（兼容），内部已切换到递归规范序列化。
- `createQueryCoalescer(options)`：事故修复版合并器，`run(spec)` / `runQuery(spec)`。
- `buildQueryKey / queryKey / keyFromQuery`、`astFromParams / toQueryAst / parseQueryString`、
  `collectDiscriminants / extractTenant / canonicalStringify`、AST 节点构造器。
- `createReuseIndex(options)` / `toTrailEntries(records)`：复用台账与日志投影。
- `CoalesceTimeoutError`（`.role: 'leader' | 'waiter'`、`.phase`、`.key`）、
  `TenantIsolationError`（`.code = 'TENANT_MISMATCH'`）。

## `createQueryCoalescer` 关键选项

| 选项 | 默认 | 含义 |
|---|---|---|
| `now` | `Date.now` | 时钟注入（测试/回放） |
| `reuse` | 内部新建 `createReuseIndex` | 外部台账可共享 |
| `retentionMs` / `investigationWindowMs` | 24h | 复用关系保留期，由排查窗口定 |
| `logger` | `null` | 函数或 `{ record(e) }`，每个请求的每个事件都推送 |
| `tenantGuard` | `true` | 合并层租户一致性校验 |
| `onTenantMismatch` | `'isolate'` | `isolate` 独立执行+记违规；`reject` 抛 `TenantIsolationError` |
| `leaderAttempts` | `2` | 发起者尝试次数（含首发；超时/可重试错误触发重试） |
| `leaderTimeoutMs` | `30000` | 发起者单次尝试 deadline |
| `waiterTimeoutMs` | `30000` | 等待者独立等待预算，超时直接返回 |
| `waiterRetry` | `true` | 领导者失败后等待者各自重试一次 |
| `waiterRetryTimeoutMs` | `30000` | 等待者自重试 deadline |
| `sleep` / `backoffBase` / `backoffFactor` / `backoffCap` | 1 / 2 / 50 | 发起者重试退避（`sleep` 可注入空函数） |

返回对象：`run`、`reuse`、`reusedBy(id)`、`reusedFrom(id)`、`violations()`、
`groups()`、`stats`（requests/leaders/waiters/sharedHits/leaderRetries/waiterRetries/
leaderTimeouts/waiterTimeouts/tenantViolations/inflightGroups 等）。

## 测试

- `test/coalesce.test.mjs`：原始合并器基线用例（7）。
- `test/ast-key.test.mjs`：AST 键完备性、顺序无关、变异不变量、缓存共用键（12）。
- `test/reuse-index.test.mjs`：留痕、正/反查、拓扑、保留期（7）。
- `test/query-coalescer.test.mjs`：合并语义、租户隔离、超时角色、重试、失败自愈、守卫（13）。
- `test/incident.test.mjs`：两租户订单串单事故的端到端复现（4）。
