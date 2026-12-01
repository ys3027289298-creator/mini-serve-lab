# router

路由模块。包含两套实现：

- `src/router.mjs`：最初的**线性遍历**基线（`compile` / `match` / `score`），每条路由编译成段数组，请求从头逐条匹配；保留原测试，也是压测里的对照基线。
- `src/trie.mjs`：**段式前缀树**路由器（`RouteTree` / `HotRouter` / `buildRouteTree`），支持静态段、`:param` 参数段、`*` 通配段，优先级在树结构里体现。

`node --test` 跑全部自检（含 `test/trie.test.mjs` 的 21 个用例）。

## 前缀树结构与匹配优先级

每个节点（`TrieNode`）同时持有三类子节点：

| 子节点 | 结构 | 语义 | 查找顺序 |
|---|---|---|---|
| `staticChildren` | `Map<精确段, Node>` | 静态段独立子节点，O(1) 精确命中 | 1（最先） |
| `paramChild` | 单个 `Node` | `:name`，吃掉任意非空段 | 2（静态失败后回退） |
| `wildChild` | 单个 `Node` | `*`，吞掉当前段及全部剩余段，终结 | 3（最后） |

查找是带回退的有序 DFS：先走静态子树；静态分支不能匹配整条路径时回退到参数槽；
参数分支也失败才落到通配。因此 `/users/list` 与 `/users/:id` 共存时，
`/users/list` 永远命中静态路由——与插入顺序无关（有测试覆盖两种插入顺序）。
关键回退场景 `/users/list` + `/users/:id/posts` 下请求 `/users/list/posts`
会在静态终结节点走不通后回退参数，正确命中 `/users/:id/posts`。

## 复杂度

设路径段数为 `L`，一次查找的回退次数为 `B`，段级工作量上界为

```
C = O(L · (B + 1))
```

回退只可能沿参数槽发生；在「静态陷阱 → 参数链」的常规回退阶梯里 `B ≤ P`
（`P` 为路由表中单条路径的最大参数段数），即 `O(L·(P+1))`。
`matchDetailed(path)` 返回 `{ edgeVisits, fallbacks, paramFallbacks, ... }`
用于核对：恒有 `edgeVisits = fallbacks + 成功路径边数(≤L)`，
且 `edgeVisits ≤ L·(fallbacks+1)`（压测对 4 万+ 查询逐条验证，0 违规）。

任意表格的通用天花板是实际遍历到的树边数 `O(N·L)`（`N` 为路由数）：
当静态/参数/通配高度重叠（如大量文件代理通配路由或二进制选择组合表）时，
回退会遍历大半个树，向线性扫描退化——`bench` 的 `binary-storm` 与
`wildcard-heavy` 用例专门量化了这一极端情况。

## 热更新：整表指针交换

新表始终在树外完整 `buildRouteTree(routes)` 构建并 `finalize()`（构建期的原地
修改对在途请求不可见），发布时 `HotRouter.publish(tree)` 只做一次根引用赋值：

```js
const router = new HotRouter(buildRouteTree(routesV1));
// ...请求入口：const snap = router.snapshot(); const r = snap.match(path);
router.publish(buildRouteTree(routesV2)); // 原子交换；旧树被在途快照继续持有
```

JS 同步执行区间内赋值不可打断，所以同一请求在入口取一次 `snapshot()` 后，
遍历期间即使发布新表，看到的仍是一份完整快照，不会半新半旧。
压测中 200 次交换 × 2 万查询的快照版本不一致数为 0。
注意：`buildRouteTree` 本身是毫秒级同步工作，若在事件循环内直接构建会阻塞所有
请求（实测中位数约 3–6 ms）；生产用法应把构建放到 worker / 离线流程，
主线程只执行 `publish`（交换临界区实测摊薄约 11 ns，p99.99 约 1 µs）。

## 确定性

`buildRouteTree` 先按路径确定性排序再插入；`RouteTree.canonicalJSON()`
把静态键排序后序列化整棵树。同一张表构建两次（甚至乱序插入），
`canonicalJSON()` 逐字节相同，查询结果一致（测试与 bench 均校验）。

## 压测与选型

```bash
npm run bench:router        # 或 node router/bench/bench.mjs
```

脚本用固定种子生成 3200 条混排路由（静态/参数/通配），输出
`router/bench/results.json` 并打印摘要，内容包括：

- 旧线性遍历 vs 前缀树的查询耗时与加速比；
- 两种建树方式（一次性全量 / 增量插入 + 每 400 条定期重整）的构建耗时、
  查询耗时与 `构建+查询` 总耗时排序；
- 最坏匹配代价的计数器验证与三个对抗用例（回退阶梯、二进制回退风暴、通配重表）；
- 热更新指针交换停顿分布与并发交换快照一致性；
- 两次构建的树形确定性校验。

结论与具体数字见 [`BENCHMARK.md`](./BENCHMARK.md)。
