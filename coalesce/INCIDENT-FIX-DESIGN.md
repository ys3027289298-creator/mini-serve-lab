# 订单页串单事故：请求合并层修复设计

## 1. 事故链与修复对应

| # | 题面症状 | 根因 | 修复机制 | 代码位置 | 验证 |
|---|---|---|---|---|---|
| 1 | 两个租户的订单页看到别人的订单，非巧合 | 合并键 = 接口名 + 人工挑选的参数，漏掉最高区分位**租户**；两租户同查询被并成一组，后到者拿到先到者结果 | 键改为**按查询 AST 自动生成**：查询先解析成 AST，键 = `api ␟ Canonical(AST)`；`collectDiscriminants(AST)` 自动遍历出全部区分字段，不维护人工清单 | `src/key.mjs` `buildQueryKey` / `collectDiscriminants` | `test/ast-key.test.mjs`、`test/incident.test.mjs`；`verify.mjs` 检查 1–2 |
| 2 | 键修好后仍串：60s 内所有人拿到第一个人的结果 | 结果写入进程内缓存，**缓存键只有接口名**，TTL 60s | 缓存键与合并键**共用同一份构造逻辑** `buildQueryKey`（`cache.getQuery/setQuery` 直接调用），删除任何第二套键写法 | `cache/src/cache.mjs`、`src/key.mjs` | `ast-key.test.mjs`「缓存键与合并键是同一份构造」；`incident.test.mjs` 60s 时钟场景；verify 检查 3 |
| 3 | 日志只有发起者一个用户的痕迹，实际受影响多个 | 只记录合并后那一次真实请求；等待者无独立记录、无复用关系 | 新增复用台账 `createReuseIndex`：每个参与请求一条独立记录；`recordReuse` 建「等待者→发起者」边与反向索引；`reusedBy(leaderId)` 反查所有复用者，`reusedFrom(waiterId)` 正查；保留期 `retentionMs/investigationWindowMs` 由排查窗口定，惰性+显式 `prune` | `src/reuse.mjs`、`src/coalesce.mjs` 的 `run` | `test/reuse-index.test.mjs`、`query-coalescer.test.mjs` 留痕用例；verify 检查 4–5 |
| 4 | 真实请求慢时等待者比发起者更容易超时 | 所有等待者共享同一个超时预算（从发起时刻起算） | 每个参与者用**自己到达时刻起算的预算**：发起者单次尝试有 `leaderTimeoutMs`，等待者有独立 `waiterTimeoutMs`；超时错误带 `role: 'leader' | 'waiter'`。**发起者超时→按重试策略重发**（默认首发+1 次重试）；**等待者超时→直接把超时返回调用方，不调用 fn、不重试、不发起真实请求** | `src/coalesce.mjs` `withDeadline` / `driveLeader` / `runWaiter`、`CoalesceTimeoutError` | `query-coalescer.test.mjs` 超时三例；verify 检查 6–7 |
| 5 | 真实请求失败，错误广播给所有等待者；部分等待者参数本可成功 | 合并组把领导者的拒绝原样传播给全部等待者，等待者没有独立执行机会 | 领导者最终失败后，每个仍在等待的等待者**用自己的 fn 独立重试一次**（`waiterRetry` 默认开），成功返回自己的结果，失败返回自己的错误；该事件计入台账与日志 | `src/coalesce.mjs` `runWaiter` catch 分支 | `query-coalescer.test.mjs` 失败自愈三例；verify 检查 8 |
| 6 | 反例：只在接口入口校验租户，合并层不校验 = 绕过隔离 | 入口鉴权只证明「请求者是合法租户」，合并层若用缺租户的键共享结果，隔离在合并点被绕过 | 合并层内置**租户守卫**：组上记录领导者租户，等待者加入前比对租户签名；不一致默认 `isolate`（不并入外组，独立执行并记 `tenant-mismatch` 违规），也可配 `reject` 直接抛 `TenantIsolationError`。AST 键是第一道（结构性不可能同键跨租户），守卫是第二道（防键构造回归/带外租户） | `src/coalesce.mjs` 租户守卫分支、`TenantIsolationError`；`src/key.mjs` `extractTenant` | `query-coalescer.test.mjs` 守卫两例 + 跨时钟回归；verify 检查 9 |

## 2. 键的形式化

题面给出的不变量：

```
Key(query) 的集合维度  =  查询条件中所有区分性字段的集合
```

实现不人工列举字段，而是让键成为查询 AST 的**规范序列化**，使等式由结构保证：

```
AST(query)   ::= query(where)
               | and(clauses) | or(clauses) | not(expr)
               | cmp(field, op, value)        # 唯一的条件叶节点

Key(api, query) = api + SEP + CanonicalStringify(toQueryAst(query))

Discriminants(query) = sort( { c.field | c ∈ 所有 cmp 叶节点 } )
```

- `astFromParams` 把普通参数对象的每个自有键递归展开为条件：标量→`eq`，标量数组→`in`，嵌套对象/对象数组按 `a.b`、`items[0].sku` 路径展开。因此租户无论在顶层（事故形态）还是嵌套层都会进入 AST。
- `CanonicalStringify` 递归排序对象键（数组保序），输出确定；函数/Symbol/BigInt/NaN 直接抛错——**无法成为条件的维度 fail closed，而不是静默从键里消失**。
- `collectDiscriminants` 遍历整棵树；遇到未知节点形态走保守的全对象遍历，避免未来新增 AST 节点类型时漏采。
- 不变量测试对 `Discriminants` 中每个字段做一次改值，断言键必然改变（`ast-key.test.mjs` 第 6 例、verify 检查 2）。

**单一构造来源**：`coalesce/src/key.mjs` 的 `buildQueryKey` 同时被
- `coalesce/src/coalesce.mjs` 的 `createQueryCoalescer.run({ api, query })`，
- `cache/src/cache.mjs` 的 `getQuery / setQuery / queryKey / invalidateQuery`

调用。两个模块不再各写键逻辑；旧 `keyOf(parts)` 保留为兼容入口，内部也切到同一规范引擎（递归排序，修复旧白名单 replacer 丢掉嵌套字段的隐患）。

## 3. 合并器运行时语义

```
                         run({api, query, tenant, fn, ...})
                                      │
                     buildQueryKey(api, query)  ←─ 与缓存同一份
                                      │
                    reuse.recordRequest(每个请求一条)
                                      │
                 groups.has(key)? ── 否 ──► Leader
                                      │         ├─ 租户快照入组
                                      │         ├─ driveLeader：每尝试独立 deadline
                                      │         │    超时/可重试错误 → 退避后重试（默认 2 尝试）
                                      │         └─ 结算后摘组
                                      │
                                      是 ──► Waiter
                                                ├─ 合并层租户守卫（不一致 → isolate/reject + 违规台账）
                                                ├─ reuse.recordReuse(leaderId ← waiterId) + 反向索引
                                                ├─ race(group.promise, 自己的 waiterTimeout)
                                                │    ├─ 组成功        → 共享结果，outcome=shared
                                                │    ├─ 自己超时      → CoalesceTimeoutError(role=waiter)
                                                │    │                  直接返回，不调用 fn
                                                │    └─ 组最终失败    → 自己的 fn 独立重试 1 次
                                                │                       ├─ 成功 → waiter-retry-ok
                                                │                       └─ 失败 → 返回自己的错误
```

超时处理对照表（题面要求的语义区分）：

| 角色 | 超时来源 | 错误标记 | 处理 | 是否发起真实请求 |
|---|---|---|---|---|
| 发起者 leader | 单次尝试 `leaderTimeoutMs`（从该次尝试起算） | `CoalesceTimeoutError.role='leader'` | 按 `leaderAttempts`/退避重试；耗尽则以 leader 角色拒绝 | 首发 + 重试 |
| 等待者 waiter | 自己的 `waiterTimeoutMs`（从到达合并层起算，独立预算） | `role='waiter'`，`phase='wait'` | 直接把超时返回调用方 | 否 |
| 等待者自重试 | `waiterRetryTimeoutMs` | `role='waiter'`，`phase='waiter-retry'` | 一次独立尝试的 deadline | 是（仅领导者失败后） |

## 4. 留痕与反查

- 台账记录两类对象：**请求记录**（`id/role/api/key/tenant/traceId/outcome/leaderId/joinedAt/settledAt`）与**复用边**（`{leaderId, waiterId, key, api, at}`）。
- 反查 API：
  - `coalescer.reusedBy(leaderId)` / `reuse.reusedBy(leaderId)` —— 从一次真实请求找到所有复用它的等待者（排障正向：一个根因请求 → 全部受影响用户）。
  - `coalescer.reusedFrom(waiterId)` —— 一个等待者复用了哪一次请求。
  - `reuse.relations()` —— 完整复用拓扑边。
- 所有事件同时可推给日志系统：`createQueryCoalescer({ logger })` 接受函数或带 `record(entry)` 的对象（可直接传 `createTrail()` 实例）；`toTrailEntries(records)` 提供到 trail 条目形状的投影（含 `reuseOf/role/outcome`）。
- 保留期：`createReuseIndex({ retentionMs })` 或 `{ investigationWindowMs }`，值取单次故障排查窗口（如 30 天）。读写时惰性 `prune`，也可显式 `prune(now)`；超限按最旧淘汰有 `maxRecords` 硬上限。时间戳一律由台账自己的时钟盖章，合并器不注入外部 `at`，避免多时钟下保留期误清（有跨时钟回归测试）。

## 5. 隔离防线（对「反例」的闭环）

租户隔离现在有三层，任何一层单独失效都不至于串数据：

1. **接口入口鉴权/校验**（既有，`validate` 等）：确认调用方身份与合法租户。
2. **AST 键的全维度覆盖**（本修复核心）：租户是 AST 中的 cmp 叶节点，进入规范键；不同租户不可能命中同一合并组，也不可能命中同一缓存键。
3. **合并层租户守卫**（本修复新增）：即使出现键构造回归、或租户以带外方式（鉴权上下文 `spec.tenant`）传入而查询体未含租户，合并点也会比对组内租户；不一致绝不共享结果，按配置隔离执行或拒绝，并留下 `tenant-mismatch` 违规记录供告警。

题面反例「只在接口入口校验租户，合并层不校验，等于绕过了隔离」对应的正是第 3 层缺失。

## 6. 取舍

合并/共享的收益是下游请求数与资源占用下降（N 个并发相同查询 → 1 次真实调用 + 1 份缓存），代价是**风险集中**：一次错误的键或一次领导者失败会影响整组等待者。本设计对风险集中的两处做了对冲：

- 键的完备性由 AST 结构 + 逐字段变异测试保证，而不是靠人工列举（漏一个字段就是事故）。
- 领导者失败不再广播式定生死：等待者保留一次独立自救机会；等待者超时用独立预算，不会被慢发起者拖到超时。
- 留痕与反查把「集中影响面」变得可观测：故障后能从一个真实请求枚举全部受影响请求，配合排查窗口保留期满足客服/排障取证。

## 7. 验证

- `node --test`（仓库根）：**582 通过 / 0 失败**（基线 546 + 本模块新增 36 个用例，分布在 `test/ast-key.test.mjs` 12、`test/reuse-index.test.mjs` 7、`test/query-coalescer.test.mjs` 13、`test/incident.test.mjs` 4；原有 `coalesce/test/coalesce.test.mjs` 7 个用例与 `cache/test/cache.test.mjs` 10 个用例一字未改且全过；coalesce 目录合计 43 个用例，连跑 3 轮无 flaky）。
- `node coalesce/verify.mjs`：**10/10 硬断言通过，退出码 0**，结构化结果写入 `coalesce/verification-results.json`。
- 改动文件：`coalesce/src/key.mjs`（新）、`coalesce/src/reuse.mjs`（新）、`coalesce/src/coalesce.mjs`（扩展，保留原导出）、`cache/src/cache.mjs`（接入共享键）、新增 4 个测试文件、`verify.mjs`、本设计文档、两个 README。
