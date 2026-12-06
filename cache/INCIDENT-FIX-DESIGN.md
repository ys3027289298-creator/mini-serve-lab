# 首页中文串缓存事故：Vary 变化维度修复设计

> 事故：海外用户打开首页看到中文界面，刷新几次又恢复正常，客服查不出规律。
> 本文记录缓存为什么会串语言、维度键与命中率式子怎么落代码、维度边界怎么判定、
> 两成复查阈值、网关与应用声明收敛，以及全部验证证据。

## 1. 题面论断与实现对应

| # | 题面内容 | 根因 / 结论 | 实现位置 | 验证 |
|---|---|---|---|---|
| 1 | 海外用户看到中文，刷新几次又正常，客服查不出规律 | 首页响应没有声明任何变化维度；缓存只按地址存，正确性取决于谁第一个触发回源。首个中文用户写入的副本被所有语言、所有设备的请求共用；TTL 到期后任一用户的回源都会重写整份缓存，污染方向还会翻转，所以表现为时好时坏 | `cache/test/vary-incident.test.mjs` 第 1 例用注入时钟完整复现：中文桌面首访写入后，英文移动请求命中中文桌面版；TTL 到期英文回源后，中文请求又拿到英文移动版 | 事故测试第 1 例；`cache/verify.mjs` 检查 1 |
| 2 | 内容依赖两个请求头：语言、设备类型 | 首页文案随 `Accept-Language` 变化，布局与导航随 `X-Device-Type` 变化；仓库里的 `negotiate` 模块处理的是 `Accept` 内容类型协商，与缓存维度声明是两件事 | 内容模型 `renderHome`（测试与 verify 内的具体实现，非 mock）给出 zh/en × mobile/desktop 四种真实页面 | 事故测试第 2、4 例 |
| 3 | 要声明变化维度；缓存键要覆盖所有影响响应的请求头，写成式子 | 新增 `buildCacheKey(url, headers, vary)`：`K = url ‖ ⋃_{h∈D} h=值(H[h])`，维度名小写、头名大小写不敏感读取、值 `encodeURIComponent`；`Vary` 字符串或维度数组都接受；`Vary: *`  fast-fail 抛错 | `vary/src/vary.mjs` `buildCacheKey` / `readHeader` / `dimensionValue` / `normalizeDims` | `vary/test/vary.test.mjs` 建键 6 例；`cache/test/vary-cache.test.mjs` 14 例 |
| 4 | 加上语言和设备之后不串了 | 新增 `createVaryCache`：每个复合键一个条目，命中前按同一式子取键；四桶（2 语言 × 2 设备）各 10 次共 40 请求，只有 4 次回源，36 次命中，每个响应都等于自身维度的渲染结果 | `cache/src/vary-cache.mjs` `createVaryCache` / `getWithMeta` | 事故测试第 2 例；verify 检查 2、10；`gateway/test/gateway.test.mjs` 桶隔离例 |
| 5 | 命中比例写成式子：有效键数除以总键数 | `stats()` 同时给出口径：`keyRatio = effectiveKeys / totalKeys`，有效键指至少产生过一次命中（被第二个请求复用）的键；纯函数 `effectiveKeyRatio(effectiveKeys, totalKeys)` 分母为 0 返回 0。另有请求口径 `hitRate = hits / requests` | `cache/src/vary-cache.mjs` `stats` / `effectiveKeyRatio` / `hitRate` | `cache/test/vary-cache.test.mjs` 式子例；事故测试第 3 例（3 键 2 复用 = 2/3）；verify 检查 3 |
| 6 | 维度加得太多：把用户标识加进去，命中率掉到接近零，等于没有缓存 | 60 个不同用户各访问一次、流量在四个内容桶均匀分布：正确两维下 4 键、56 次命中（`56/60 ≈ 0.933`，`keyRatio = 1`）；加入 `X-User-Id` 后 60 个用户 60 个键、0 命中、`keyRatio = 0`、60 次回源。内容仍然正确，损失的是复用 | `createVaryCache({ vary: 'Accept-Language, X-Device-Type, X-User-Id' })` 的对比流量；事故测试 `runTraffic` | 事故测试第 5 例；verify 检查 5 |
| 7 | 维度只该包含影响内容的头，不该包含标识身份的头；边界由内容是否随该头变化定出 | `auditDimensions(candidates, probe, samples)` 对每个候选头取不同值渲染，内容集合大小大于 1 才判 `changesContent: true`；`contentDimensions` 取出最小维度集。对真实 `renderHome` 审计：语言 true、设备 true、`X-User-Id` false，选出的声明正好是 `accept-language, x-device-type` | `vary/src/vary.mjs` `auditDimensions` / `contentDimensions` / `headerChangesContent` | `vary/test/vary.test.mjs` 审计例；事故测试第 4 例；verify 检查 4 |
| 8 | 改完之后命中率回来了 | 同一份 60 用户流量把 `X-User-Id` 移出维度后：`hitRate` 回到 `56/60`，`keyRatio` 回到 1，总键数回到 4 | 事故测试第 5 例后半；verify 检查 7 |
| 9 | 命中率下降幅度超过两成就要复查维度设计 | `evaluateDimensionChange({ baselineRatio, currentRatio, threshold = 0.2 })` 计算 `drop = baseline - current`，`drop > 0.2 + 1e-9` 时 `reviewRequired`。事故流量的请求命中率降幅 `0.933 → 0`（drop ≈ 0.933）、键比例降幅 `1 → 0`，都触发；边界 `0.5 → 0.3`（drop 恰为 0.2）不触发，`0.9 → 0.69`（drop ≈ 0.21）触发 | `vary/src/vary.mjs` `evaluateDimensionChange` / `DIMENSION_REVIEW_DROP` | `vary/test/vary.test.mjs` 阈值例 6 个断言；事故测试第 5 例；verify 检查 6 |
| 10 | 维度声明在网关和应用两处各写一遍，不一致时网关按自己的存、应用按自己的算 | `declarationDrift(appVary, gatewayVary)` 给出 `missingAtGateway` 与 `extraAtGateway`。旧网关表只有 `Accept-Language`（应用已加设备）时检出 `missingAtGateway: ['x-device-type']`；用旧表建键复现边缘串内容：同语言不同设备的移动请求拿到桌面版。网关私加 `X-User-Id` 时检出 `extraAtGateway: ['x-user-id']` | `vary/src/vary.mjs` `declarationDrift` / `gatewayDimensions`；`gateway/src/gateway.mjs` `createGateway` | 事故测试第 6 例；`vary/test/vary.test.mjs` 漂移 3 例；`gateway/test/gateway.test.mjs` 漂移例；verify 检查 8、9 |
| 11 | 收敛到一处：由应用声明，网关透传 | `createGateway({ appVary, upstream })` 的维度集合直接取自应用声明，底层缓存用同一组维度建键；响应 `Vary` 原样透传，应用漏带时用同一份声明补齐；`checkDeclaration` 保留对旧网关配置的漂移检查。收敛网关下 en/mobile 与 en/desktop 分别 MISS 且内容正确，重复 en/mobile 为 HIT | `gateway/src/gateway.mjs` | `gateway/test/gateway.test.mjs` 7 例；事故测试第 6 例收敛段；verify 检查 10 |
| 12 | 取舍：维度多则准但命中低；反例是把所有头塞进去，等于每请求一个键 | 10 个头（含每请求唯一的 `X-Request-Id`、`Authorization`、`Cookie`、`X-User-Id`）全部入维度：20 个请求 20 个键、0 命中，但 20 份页面内容完全相同 | 事故测试第 7 例；verify 检查 11；`cache/test/vary-cache.test.mjs` 高基数例 |

## 2. 事故时间线（修复前）

设首页只有一个缓存键 `/`，缓存 TTL 足够覆盖一次访问高峰。

```
t0   中文桌面用户首次打开首页
     -> cache.get('/', loader) miss -> renderHome(zh-CN, desktop)
     -> 整份中文桌面 HTML 写入键 '/'，响应没有 Vary 头
t1   海外英文移动用户打开
     -> 键仍是 '/' -> 命中 t0 的副本 -> 返回中文桌面 HTML
     -> 语言错（中文）、设备布局错（desktop 导航 5 项而非 mobile 3 项）
t2   客服让用户刷新几次
     -> TTL 未到：每次都命中同一份污染副本，现象稳定复现
t3   某时刻条目过期（或被淘汰/某层缓存重启）
     -> 下一个请求是谁，就用谁的头回源并重写 '/'
     -> 若回源者是英文移动用户，英文移动版成为新的“公共副本”
     -> 此时中文用户反而可能看到英文；用户再刷新，可能又遇到中文回源
```

客服查不出规律，因为规律不在用户侧，而在“哪个维度组合最先写入这个单键”和
“过期后谁触发回源”。多节点缓存还会让不同节点各自经历这条时间线，同一用户
刷新落到不同节点时表现为“有时正常”。

修复后每个维度组合有独立键：

```
K('/, zh-CN, desktop')  -> 中文桌面版
K('/, zh-CN, mobile')  -> 中文移动版
K('/, en-US, desktop') -> 英文桌面版
K('/, en-US, mobile') -> 英文移动版
```

每个键只被同语言、同设备的请求读取和回写，首写者不再影响其他维度。

## 3. 形式化

### 3.1 缓存键

记请求目标地址为 `url`，请求头集合为 `H`，应用声明的维度集合为

```
D = { h : 内容随 H[h] 的取值变化的请求头 }
```

维度键为

```
K = url + "::vary::" + join("&", d_i + "=" + encodeURIComponent(trim(H[d_i])))
```

其中维度名统一小写，头名按大小写不敏感查找，缺失头取值为空串。`D` 为空时 `K = url`。
`Vary: *` 表示响应随未列出的因素变化，任何共享键都不安全，实现选择抛错而不是猜测。

这与 HTTP `Vary` 语义一致：缓存可以用一份响应服务多个请求，当且仅当这些请求在
`Vary` 列出的所有头上取值相同。`vary.matches` 提供逐维匹配，`buildCacheKey`
把同一判定做成确定性的复合键。

### 3.2 命中率两个口径

请求口径（常规监控）：

```
hitRate = hits / requests
```

键口径（题面给出的式子，衡量维度设计让多少键真正被复用）：

```
totalKeys    = 累计创建的复合键数
effectiveKeys = 其中 hits > 0 的键数（至少被第二个请求用过一次）
keyRatio     = effectiveKeys / totalKeys
```

加入高基数身份头 `x-user-id` 后，若每个用户在统计窗口内只访问一次，则
`totalKeys = requests`、`effectiveKeys = 0`、`keyRatio = 0`，与“没有缓存”等价。

### 3.3 维度边界判定

对候选头 `h` 和一组对比取值 `v_1..v_n`，固定其他维度，调用真实渲染：

```
changesContent(h) = |{ render(h = v_i) : i = 1..n }| > 1
D = { h ∈ candidates : changesContent(h) }
```

判定依据只有一个：这个头变化之后响应内容会不会变。身份头（用户标识、
`Authorization`、`Cookie` 中的会话身份）在公共首页上不改变内容，排除。
个性化页面如果确实按用户渲染，那么用户标识就是内容维度，应当为那部分
（通常是独立的个性化片段或独立缓存空间）单独建模，不能把公共首页缓存键
绑到身份头上。

### 3.4 复查阈值

```
drop = R_baseline - R_current
reviewRequired = drop > 0.2
```

`0.2` 即两成；实现加 `1e-9` 浮点容差，正好等于边界不触发（规则原文是“超过”）。
维度变更前后各跑同一流量得到两个比例，降幅超阈值就回到 3.3 重新审计维度集合。

### 3.5 声明收敛

设应用声明为 `V_app`，网关旧配置为 `V_gw`：

```
missingAtGateway = dims(V_app) - dims(V_gw)
extraAtGateway   = dims(V_gw) - dims(V_app)
consistent       = missingAtGateway = ∅ 且 extraAtGateway = ∅
```

收敛后网关维度集合 `D_gw = dims(V_app)`，网关缓存键与应用内容判定使用同一组头；
网关响应透传应用的 `Vary`。声明的唯一维护点在应用代码，网关只做透传和漂移检查。

## 4. 代码结构

```
vary/src/vary.mjs            原有 parse/merge/matches/missing 不变；
                             新增 readHeader/dimensionValue/normalizeDims/formatVary/
                             buildCacheKey/auditDimensions/contentDimensions/
                             headerChangesContent/evaluateDimensionChange/
                             declarationDrift/gatewayDimensions
vary/test/vary.test.mjs      原 12 例 + 新 17 例 = 29 例
cache/src/vary-cache.mjs     新增 createVaryCache：复合键、TTL、并发合并、统计
cache/test/vary-cache.test.mjs       新增 14 例单元测试
cache/test/vary-incident.test.mjs    新增 7 例事故端到端（含 60 用户流量与全头反例）
cache/verify.mjs             12 条硬断言，产出 cache/verification-results.json
cache/verification-results.json      verify 运行产物（12/12 通过）
gateway/src/gateway.mjs      新增 createGateway：应用声明 + 网关透传 + 漂移检查
gateway/test/gateway.test.mjs        新增 7 例
gateway/README.md            新模块说明
vary/README.md、cache/README.md      模块文档更新
```

原有 `cache/src/cache.mjs` 与它的 10 个测试一行未改；原有 `vary` 的 12 个测试全部保持。

## 5. 验证记录

- `node --test`（仓库根，`npm test`）：基线 546 个测试全绿；改动后 **591 个测试全部通过，
  0 失败**，连续三轮结果一致。新增 45 个测试（vary +17、vary-cache 14、gateway 7、
  incident 7）。
- `node cache/verify.mjs`：**12/12 检查通过，退出码 0**，结构化结果写入
  `cache/verification-results.json`。关键数字：修复态 40 请求 / 4 回源 / `hitRate 0.9` /
  `keyRatio 1`；60 用户稀疏流量正确维度 `hitRate 56/60`、4 键，加用户标识后
  60 键 0 命中；阈值复查 drop ≈ 0.933 触发；全头反例 20 请求 20 键。
- 全部新增与修改的 `.mjs` 文件通过 `node --check`。
- 测试全部使用具体的内容模型与确定性时钟/流量，没有 mock 被测模块，没有硬编码
  “通过”分支；verify 的每条断言都对应题面的一个论断。

## 6. 取舍

维度集合是准确性与命中率之间的旋钮：维度覆盖所有内容相关头才能消除串内容；
每多一个高基数维度，键基数相乘式膨胀，命中率下降。纪律是用 3.3 的审计圈定
最小充分集合，用 3.4 的两成阈值监控维度变更的代价，用 3.5 的单一声明避免
两层各自定义维度。把所有头都声明为维度是这条曲线的极端端点：隔离绝对正确，
缓存退化成每请求一个键，命中率为零。
