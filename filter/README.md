# filter

`node --test` 跑自检。

过滤器链：显式顺序、彻底短路、明确异常语义。三个结论：

1. **顺序的声明方式** —— 每个过滤器用 `reads`/`writes` 声明它读写了请求的哪些部分
   （如 `auth` 写 `identity`，`ratelimit` 读 `identity`）。依赖由读写关系推导
   （写者先于读者，写-写冲突按名字定序并记入 `conflicts`），注册时按依赖拓扑排序，
   平级按（名字, 注册序号）取最小。顺序不再依赖文件加载顺序，同一份声明在任何
   环境排出同一条链；`chain.plan()` 可审查执行序。依赖成环直接抛错。
2. **短路的终止点** —— 任一过滤器返回 `false` 或 `{ reject: 原因 }` 即终止主链，
   后面的过滤器一步都不跑。终止点由「拒绝之后还有没有需要清理的资源」决定：
   已执行的过滤器声明了 `cleanup` 的，逆序走完清理阶段，再把拒绝原因交给
   错误处理（`onError`）；没有清理就立即终止。
3. **异常的语义** —— 默认 fail-closed：异常让整条链失败并进入错误处理，不会被
   最外层兜底吞成成功响应。`critical: true` 的安全过滤器强制 fail；只有显式
   `onError: 'continue'` 的非安全过滤器（如 metrics）允许记录异常后继续。

## 两种实现对照

| | 链式过滤器（本实现） | 声明式中间件配置 |
|---|---|---|
| 灵活性 | 高：运行时增删、条件注册、每步是完整函数 | 中：配置表达不了条件逻辑，总要留逃逸口 |
| 可维护性 | 中 → 高：裸链顺序靠约定（本次事故根因），补上 reads/writes 声明后顺序显式可推导 | 高：顺序显式、可 diff、可审查 |

结论：选**链式过滤器 + 声明式顺序元数据**。执行保持链式（灵活），顺序用
reads/writes 声明推导（可维护性补齐），等价于把声明式配置的优点搬进链式实现，
而不引入单独的配置层。反例（所有逻辑塞进一个前置大函数）不取：中间插一步要
整体重构，且改完无法验证只改了那一处。

## 用法

```js
const chain = createChain({ onError: (outcome, ctx) => { /* 拒绝/异常统一入口 */ } });
chain.use(auth,      { name: 'auth',      reads: ['headers'], writes: ['identity'], critical: true });
chain.use(parse,     { name: 'parse',     reads: ['body'],    writes: ['params'] });
chain.use(ratelimit, { name: 'ratelimit', reads: ['identity', 'params'] });
chain.use(acquire,   { name: 'acquire',   writes: ['conn'], cleanup: (ctx) => release(ctx) });
const r = await chain.run(ctx); // r.trace 记录执行链，重放同一串请求结果一致
```
