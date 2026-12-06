# 比价站缺货事故修复设计：偏移分页 → 复合键游标 + 失效识别 + 统计估算总数 + 来源限流 + 链接净化

> 事故：比价站反馈我们约**一半商品显示缺货**，但实际库存正常；一周内我方流量掉了两成。
> 排查发现比价站按我们的**偏移分页接口**遍历，而抓取期间数据持续新增，偏移漂移造成
> 整批商品被跳过、后续页重复——漏掉的商品不会被同步，比价站侧只能按缺货/下架处理。
> 本文记录事故机理、五条修复的形式化与取舍、两条分页路线的成本/完整性实测对照，
> 以及三条「误差 ≤ 两成」验收门与重放一致性的验证结果。

## 1. 题面论断 → 根因 → 修复 → 验证映射

| # | 题面论断 | 根因 | 修复机制 | 代码位置 | 验证 |
|---|---|---|---|---|---|
| 1 | 一半商品缺货、库存实际有、流量一周掉两成 | 比价站用 offset 遍历；新增前插使分页窗口平移，第二页开头批次被跳过，漏抓商品在比价站侧无数据 | 分页方式换成**游标**：下一页起点 = 上一页最后一条的排序键 | `pagination/src/pagination.mjs` `cursorPageStrict`；`feed/src/api.mjs` `list` | `feed/test/incident.test.mjs` 测试 1/2；`feed/verify.mjs` check 1–3 |
| 2 | 第一页取完后有人在前面插新商品，第二页起点后移，原第二页开头那批被跳过 | offset 是「位置」而非「键」：`slice(offset, offset+L)` 依赖列表固定；前插 m 行后同一偏移对应的行整体前移 m | 键范围扫描 `K(p) > K(last)`，与位置/插入无关 | `cursorPageStrict` 的 `sliceAfter`；SQL `WHERE (created_at,id) > ($1,$2) ORDER BY ... LIMIT` | 最小复现断言 id20 被跳过；标准剧本 offset 漏 100/300、cursor 0 |
| 3 | 式子：下一页起点 = 上一页最后一条的排序键；键由写入顺序定出；唯一稳定，不能只看时间；时间相同要有第二排序键 | 单时间戳不唯一（同批写入/同毫秒），仅按时间排序无全序，分页边界可能并列 | 复合键 `K(p) = [createdAt, id]`（有单调写入序号时用 `[writeSeq, id]`）；`compareSortKey` 元组逐段数值比较；`sortByKey` 得到唯一全序 | `productSortKey` / `compareSortKey` / `sortByKey` | `pagination/test/cursor-strict.test.mjs` 元组比较、同时间 id 决胜；incident 重放用 `tieEvery:17/5/10` 同时间戳批次 |
| 4 | 游标编码排序键，而排序键是业务字段；业务字段变了旧游标失效；正在遍历的任务会从头开始 | 旧实现 `findIndex(x => key(x) > after)` 不校验锚点是否存在：键消失后落在任意位置（或解码失败回 0），**静默**继续/重启 | 游标信封 `{v:2,k:K}`；解析后做**精确键匹配**，找不到即 `CURSOR_INVALID`（HTTP 410）/`CURSOR_MALFORMED`（400）；遍历器默认抛出，`mode:'restart'` 时显式开新一轮并计数 | `encodePageCursor/decodePageCursor/findCursorAnchor/cursorPageStrict`；`feed/src/api.mjs` `FeedCursorError`、`traverseFeed` | cursor-strict 失效三例；incident 测试 4/电池；verify check 4–6 |
| 5 | 失效判断是排序键在数据里找不到；改完之后稳定了 | 若键选了会被业务更新改掉的字段（如 `updatedAt`/`price`），每次改价都使游标失效 | 键的第一列取**写入时间/写入序号**（插入后不变），第二列取不可变主键 `id`；改价/改库存/改名不碰键 → 旧游标长期有效；失效检测作为安全网保留 | `productSortKey`；`createProductStore.update` 只改业务字段 | cursor-strict「稳定键」例；incident 测试 4c；verify check 6 |
| 6 | 比价站反馈响应没有总数，它靠总数判断抓完 | 游标分页拿精确总数要全扫（慢）；估算又怕不准 | 给**近似总数**并显式标注 `totalEstimated:true`、`totalSource`；依据表统计的**采样密度** `ρ = 均值(采样块行数)`，`T̂ = round(ρ·总块数)`（另支持 `pg_class.reltuples` 路径）；抓完以 `nextCursor=null/hasMore=false` 为准，total 仅进度参考 | `feed/src/stats-total.mjs`；API 响应 `total/totalEstimated/totalSource/totalDensity` | feed.test 密度夹具；incident 测试 5；verify check 8–9（最大误差 2.4%） |
| 7 | 限流：抓取并发很高，接口没限流，数据库被打满；要按来源而不是按接口 | 按接口限流是全局桶，一个高并发来源耗尽所有人配额，且无法区分来源 | **按来源分桶**滑动窗口：请求头 `X-Source-Id`（候选 `X-Partner-Id/X-Crawler-Id/X-Feed-Source/X-Client-Id`）优先；无头按 `req.ip`/`X-Forwarded-For` 首跳/socket 地址兜底；再无则 `anonymous`；每源独立窗口，拒绝 429 + `Retry-After` + `X-RateLimit-*`；被拒请求不到存储层 | `ratelimit/src/source-ratelimit.mjs`；`feed/src/api.mjs` 接入 | source-ratelimit 12 例；incident 测试 6（50 并发→5 放行/45 拒绝，DB 查询恰 5）；verify check 10 |
| 8 | 首页链接带会话参数，比价站把会话参数当成路径的一部分；要去掉无关参数 | 链接生成把渲染会话 `sid/JSESSIONID/PHPSESSID/...` 拼进查询串或路径矩阵段 `;jsessionid=`，比价站 URL 归一化把它当资源路径，同一商品多链接、去重失效 | 公开链接净化：会话参数名单 + 命名模式大小写不敏感剥离；路径矩阵会话段剥离；`canonicalPublicUrl` 生成时过滤；`cursor/limit/page/category` 等业务参数保留 | `link/src/link.mjs` `isSessionParam/stripPathSession/stripSessionParams/canonicalPublicUrl`；API home/links | session-params 10 例；incident 测试 7；verify check 11–12 |
| 9 | 取舍：偏移简单但有遗漏；游标准但兼容性差；两条路各算一次实现成本与数据完整性，照这两个指标挑 | 见第 4 节实测对照 | 成本清单加权打分 + 同一漂移剧本跑两条路线；完整性门 `errorRate ≤ 0.2` 筛选；仅 cursor 达标 → 选 cursor；记录反例「只加 total 不改分页，遗漏照样存在」 | `feed/src/strategy.mjs` `implementationCost/compareCompleteness/chooseStrategy` | incident 测试 8；verify check 14；本文件第 4 节 |
| 10 | 盯住：分页方式、游标失效、总数来源，三者误差不超过两成；同一次遍历重放两次给同样商品集合 | 验收需可重复、可量化 | `feed/verify.mjs` 14 项硬断言输出 `verification-results.json`：三门分别 0 / 0 / 0.024；双次重放序列与集合全等 | `feed/verify.mjs` | `node feed/verify.mjs` 14/14；`node --test` 605/605 |

## 2. 事故机理：偏移为什么会丢商品

设旧接口按列表顺序（最新写入在前，`ORDER BY created_at DESC, id DESC`）返回，
页大小 `L`，抓取方第 `k` 页请求偏移 `o_k = kL`，对当前列表 `G_k` 切片：

```
P_k = G_k[o_k : o_k + L]
```

初始列表 `O = [o_0, o_1, …, o_{N-1}]`（从前到后 = 新到旧）。
第 1 页取 `O[0:L]` 后，写入方在前部插入 `m` 个新商品 `N_0…N_{m-1}`：

```
G = [N_0,…,N_{m-1}, o_0, o_1, …, o_{N-1}]      # 长度 N+m
```

第 2 页仍取偏移 `L`：

```
P_2 = G[L : 2L] = O[L-m : 2L-m]
```

- 与第 1 页 `O[0:L]` 的交集 `O[L-m : L]` 共 **m 条重复**；
- 原本第 2 页应取的 `O[L : 2L]` 中，尾部 `O[2L-m : 2L]` 共 **m 条被跳过**；
- 新插入的 `N_*` 位于偏移 `0..m-1`，而抓取偏移只增不减，**永远不会被任何后续页覆盖**。

偏移量是「相对于一份不断变化的列表的位置」，列表一变，每个偏移的含义都变。
抓取期间写入持续发生时，漂移沿页传播，遗漏与重复逐页累积。标准剧本
（200 初始、`L=20`、10 个页边界各前插 10 个，真值 300）实测：

| 路线 | 抓取槽位 | 去重后覆盖 | 遗漏 | 重复 | 遗漏率 | 综合误差率 |
|---|---:|---:|---:|---:|---:|---:|
| offset（旧） | 300 | 200 | **100** | **100** | 0.333 | **0.667** |
| cursor（新） | 300 | 300 | **0** | **0** | 0 | **0** |

比价站侧的表现就是：只有约三分之二（在更剧烈的持续写入下接近一半）的商品
被同步，未同步商品在比价站没有报价/库存数据，被展示为缺货；流量与转化随收录量下滑。

**反例**：只给 offset 响应加 `total`（或让抓取方按 total 算页数）不改分页方式，
`total` 只告诉抓取方「有多少页」，上面的窗口平移照样发生——
`chooseStrategy().counterexample` 与 incident 测试「反例」固化了这一点。

## 3. 游标分页的形式化

### 3.1 唯一稳定排序键

数据写入顺序由写入路径的单调序列体现。定义排序键：

```
K(p) = ( w(p), id(p) )
w(p) = p.writeSeq 若存在（数据库自增/序列，严格单调）
       否则 p.createdAt（写入时盖的时间戳，毫秒）
id(p) = 商品不可变主键（唯一）
```

性质：

1. **全序唯一**：`id` 唯一，故 `K(p) = K(q) ⇔ p = q`；即使 `createdAt` 相同
   （同批写入、同毫秒），第二键也分出先后。元组比较逐段进行，数字按数值比较
   （不能用 JS 数组的 `>`——它会把数组 `ToString` 成逗号串，`[10,1] > [2,9]`
   会得到错误结果；`compareSortKey` 有专门测试）。
2. **稳定**：`w` 是写入时刻/写入序号，插入后不变；`id` 不可变。
   改价、改库存、改名、改状态等业务更新都不修改 `K`，进行中的抓取游标不因
   业务字段更新而失效（有测试：改 `price/stock/name` 后旧游标正常续到 id6–10）。
3. **可索引**：生产库建 `(created_at, id)`（或 `(write_seq, id)`）复合索引，
   游标查询是索引范围扫描，不是偏移扫描。

### 3.2 翻页式子

设当前有序集 `S = sortByKey(rows)`，上一页末条键为 `c = K(last)`（首页 `c = ⊥`）：

```
start(c) = min { i | compare(K(S[i]), c) > 0 }     # 第一个严格大于锚点键的位置
page(c,L) = S[start(c) : start(c)+L]
nextCursor = encode( K(last(page)) )   当 start(c)+L < |S|，否则 null
```

游标是不透明 base64url 信封：`C = b64url( JSON({ v:2, k:K(last) }) )`，
`v` 为键结构版本，便于将来演进。抓取方不需要理解键内容，只透传 `cursor`。

插入的新行其键落在写入顺序的对应位置；无论插在锚点之前还是之后，
「锚点精确 + 严格大于」都保证：已取的不重取，未取的不漏。仿真中在遍历过程中
按页注入前插批次，cursor 路线 300/300 全覆盖、0 重复。

### 3.3 游标失效的识别与处理

游标里编码的是排序键的**值**。若锚点行被删除，或部署中曾把会变的业务字段
（如 `updated_at`、价格）当作键的第一列，键值在当前数据中就可能不存在。
失效判据严格按题面：

```
invalid(C) ⇔ decode(C) 失败（CURSOR_MALFORMED）
          或 ∄ p ∈ S : compare(K(p), C.k) = 0   （CURSOR_INVALID）
```

- 服务端 `cursorPageStrict` 返回 `{ ok:false, error:{code,...} }`；
  API 层映射 `CURSOR_INVALID → 410 Gone`、`CURSOR_MALFORMED → 400`，
  响应体带 `error/code/message/cursorKey`。**服务端绝不静默回第一页**。
- 抓取遍历器 `traverseFeed`：`mode:'fail'`（默认）把 `FeedCursorError` 抛给
  抓取任务记录告警；`mode:'restart'` 时记录 `invalid[]`、`restarts += 1`，
  从 `cursor=null` 显式开新一轮——重启是可观测事件，不是静默行为。
- 对照反例（`silentResumeByGreaterKey`）：旧写法
  `findIndex(x => K(x) > decoded)` 不做存在性校验，锚点消失时直接落在某个
  任意位置继续，无任何信号；测试证明该路径 `anchorExists=false` 仍返回页面。

失效分类电池（5 个探针：有效×2、键不存在、畸形串、空游标）分类错误数 0，
失效门错误率 `0/5 = 0 ≤ 0.2`。

### 3.4 近似总数：采样密度

精确 `COUNT(*)` 在大表上要全扫；游标协议本身只需要 `nextCursor` 判完成，
但比价站仍要一个总数做进度与对账。采用数据库统计信息的块密度估算：

```
块统计：表共 B 个数据块；ANALYZE 无放回采样 m 个块，第 b 块存活行数 r_b
密度   ρ = (1/m) Σ r_b                     （采样密度：每块平均行数）
估算   T̂ = round( ρ · B )
误差   e = |T̂ - T| / T                    （T 为精确 COUNT，仅验收脚本计算）
```

实现同时提供 `estimateTotalFromReltuples`（直接用 `pg_class.reltuples`）。
API 响应固定带：

```json
{ "total": 1024, "totalEstimated": true,
  "totalSource": "table_stats:block_density", "totalDensity": 64 }
```

`totalEstimated:true` 是硬契约——任何消费方都不能把它当精确值。
验收夹具（128 / 300 / 1000 / 5000 / 12345 行，固定随机种子可复现采样）
最大相对误差 **0.024**（1000 行夹具，采样块恰好全满），其余 ≤ 0.011，
全部 ≤ 两成门。生产中误差随采样块数增加而下降；统计过旧时应触发 `ANALYZE`
（`store.refreshStats()` 对应这一步，请求路径只读统计快照、不全扫）。

### 3.5 按来源限流

```
source(req) = header[ X-Source-Id | X-Partner-Id | X-Crawler-Id | X-Feed-Source | X-Client-Id ]  （首个非空，大小写不敏感）
            ?? ip(req)   # req.ip → X-Forwarded-For 首跳 → socket.remoteAddress（去 ::ffff:）
            ?? "anonymous"
bucket(source) = slidingWindow(limit, windowMs)   # 每来源独立
```

- 限流键带前缀（`header:` / `ip:`）避免标识与 IP 串撞键；
- 拒绝响应 `429` + `Retry-After`（秒，向上取整）+ `X-RateLimit-Limit/Remaining/Source/Scope`，
  体为 `{ error:'RATE_LIMITED', code:'SOURCE_RATE_LIMIT', scope:'source', source, identifiedBy, retryAfterMs }`；
- 中间件在链首拦截，被拒请求不调用下游（测试断言 50 并发下存储分页查询恰为放行的 5 次）；
- 与仓库 `middleware.createChain` 直接串联可用。

实测：同一来源 50 并发、配额 5/60s → 恰好 5 个 200、45 个 429；
另一来源配额完整；无标识的两个 IP 各自独立桶，同一 IP 第 6 次被拒。

### 3.6 链接去会话参数

会话标识可能出现在两个位置：查询串（`?sid=…&JSESSIONID=…`）和路径矩阵段
（`/products/88;jsessionid=ABC`，Servlet 容器把会话 id 放在路径里）。
净化规则：

- 参数名命中会话名单（`sid/session/sessionid/session_id/jsessionid/phpsessid/connect.sid/asp.net_sessionid/csrf_token…`）
  或匹配 `/^(…)?session(_?id)?$/i`、`/\.sid$/i` 等模式，大小写不敏感，一律删除；
- 路径中 `;jsessionid=…` 之类会话矩阵段整段移除（`stripPathSession` 只删会话类段）；
- `cursor/limit/page/per_page/category` 等业务与分页参数原样保留（`cursor` 是
  游标协议的一部分，绝不能当会话参数删掉）；
- `canonicalPublicUrl(base, params)` 在生成时再次过滤，会话参数即使误传入也不落链。

## 4. 路线取舍：成本与完整性各算一次

两条路线在**同一个漂移剧本**（200 初始 / L=20 / 10 页边界各插入 10）下实测，
成本按实现清单加权（每项权重 = 复杂度，触点数 = 需新增/改动的代码面）：

| 维度 | 偏移分页 | 游标分页 |
|---|---|---|
| 机制 | `OFFSET/LIMIT` 切片（已有） | 复合键 + 元组比较 + 游标信封 + 失效识别 + 统计估算总数 + 抓取方改造 + `(created_at,id)` 索引 |
| 实现成本分（清单权重和） | **11**（5 项；含「并发写入无解」风险项权重 4） | **18**（7 项；含限流/链接两处事故修复，两条路线都要做） |
| 代码触点 | 约 4 | 约 9 |
| 契约兼容性 | 好（抓取方不用改翻页模型） | 差一些（改跟 `nextCursor`，并处理 410） |
| 漂移下遗漏率 | 0.333（100/300） | **0** |
| 漂移下重复数 | 100 | **0** |
| 综合误差率 `(遗漏+重复)/真值` | **0.667 > 0.2 门** | **0 ≤ 0.2 门** |
| 精确总数成本 | `COUNT(*)` 全扫或另建估算 | 统计密度估算（本方案） |
| 结论 | 成本低但完整性不达标，且缺陷是机制性的，加 total/加锁/快照只能缓解 | 成本高，但唯一满足数据完整性硬指标 |

决策规则（`chooseStrategy`）：先用完整性门 `errorRate ≤ 0.2` 筛选候选，
再在达标路线中比成本。结果唯一候选为 **cursor**。这与题面给定取舍一致：
「偏移简单但有遗漏；游标准但兼容性差」——本次事故的损失（一半商品假性缺货、
流量掉两成）远大于游标改造的一次性成本。

## 5. 验收指标（题面盯住的三件事 + 重放）

`node feed/verify.mjs` 输出 `feed/verification-results.json`，14 项检查全过：

| 盯住项 | 指标定义 | 结果 | 门限 |
|---|---|---:|---:|
| 分页方式 | 游标遍历在标准漂移剧本下 `(遗漏+重复)/真值` | **0** | ≤ 0.20 |
| 游标失效 | 有效/失效/畸形 5 探针分类错误率 | **0** | ≤ 0.20 |
| 总数来源 | 5 组夹具估算相对精确 COUNT 的最大相对误差 | **0.024** | ≤ 0.20 |
| 重放一致性 | 同一快照遍历两次的 id 序列与集合是否全等 | **true**（300 商品、含同时间戳批次） | 必须相等 |
| 端到端 | API+遍历器同步 200 商品（含 `tieEvery:10`） | 200/200，invalid=0，restart=0 | 全量 |
| 限流 | 50 并发同来源 | 5 放行 / 45 拒绝 / 存储查询 5 次 | 配额生效 |

全仓库 `node --test`：**605/605 通过**（基线 546 + 本次新增 59：
cursor-strict 12、source-ratelimit 12、session-params 10、feed 单元 12、feed 事故 13）。

## 6. 上线与抓取方配合

1. 表上加复合索引 `(created_at, id)`（或 `(write_seq, id)`）；上线前 `ANALYZE products`
   生成统计快照；大表定期刷新。
2. 接口保留旧 `offset/page` 参数一个兼容窗口（基础模块 `offsetPage` 未改动、
   旧测试全绿），新抓取方走 `cursor/limit`；响应同时给 `nextCursor/hasMore`
   与估算 `total`。
3. 比价站请求统一带来源头（如 `X-Source-Id: price-compare-main`），
   我方按来源配额；无标识走 IP 兜底并在日志中标注 `identifiedBy:'ip'`，
   便于推动对方带头。
4. 抓取方把翻页循环改成跟随 `nextCursor`；遇到 `410 CURSOR_INVALID`：
   记录游标与键、告警、开新一轮（`mode:'restart'` 或任务级重跑），
   不要复用旧游标静默继续。
5. 对外链接统一由 `canonicalPublicUrl` 生成，会话参数只存在于鉴权 Cookie/头，
   不进 URL。
