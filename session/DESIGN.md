# 会话互踢、设备指纹与多机房路由：三个结论与可复现验证

> 对应反馈：同一账号两台设备在线（策略上限「最多两个会话」，数量未超）却反复互踢；
> 同型号手机换机会导致旧手机仍可登录；多机房就近读缓存让用户「办公室掉线、回家又好」。
> 全部结论都有仓库内零依赖脚本复现：`npm test`（294/294 通过）与 `npm run bench:session`
> （5 个验收闸门全 PASS，机器可读结果在 `session/bench/results.json`，对照表在
> `session/bench/BENCHMARK.md`）。

## 三个结论（先给答案）

| # | 决策项 | 结论（写成式子） | 锚定数字与证据 |
|---|--------|------------------|----------------|
| 1 | **会话 id 的生成时机** | `sessionId` 在**登录时生成恰好 1 次**；有效期内恒定；`touch` 只续期 `expireAt` 不换 id；`sessionId` 仅在过期或主动登出（`destroy`/`destroyAll`）后失效 | 每条会话生命周期 id 轮换次数 = **0**；同一串 60 调用请求重放两次，登录状态向量 **0 分歧**；3×2000 条双设备轨迹上稳定设计误踢率 **0.000%**，题述「每次请求换 id」的旧实现请求冲突率 **50.0%**、轨迹感染率 **100%** |
| 2 | **设备指纹的组成** | `设备身份 = 硬件特征(model, osVersion, …) + 安装实例标识 installId`；`installId` 首次启动随机生成并持久化，同安装复用、**重装才变**；位数 `b ≥ ⌈log₂(N(N−1)/(2ε))⌉` 由同型号设备可能数量 N 与碰撞风险 ε 定出 | 1 万台同型号同版本设备：旧硬件指纹去重后 **1** 台（bug 复现），加 installId 后 **10000** 台；N=10⁷、ε=10⁻⁹ 时理论最少 **76 bit**（字节对齐 80），工程默认 **128 bit**（32 hex）；N=10⁶ 时 72bit/128bit 各生成 100 万标识碰撞 **0** |
| 3 | **多机房的读写路由** | 会话是强一致数据：读**固定路由到主库**（`primary-pin`）或走**中心化共享存储**（`centralized`），不做就近机房缓存读；会话读主路由比例 = **100%** | 3×900 条路由轨迹：主路由/中心化不一致率 **0.00%**，就近缓存 **9.07%**（23400 读中 2122 次与主库真值相反，全部是踢出后的 stale-accept）；受控剧本里两机房同刻裁决相反 **415/900**（正确策略 0）；确定性复现「办公室判掉线、家判在线」 |

附带的两项对照结论：

- **IP 不能做会话绑定**：500 次 WiFi→移动网络（IP 变更）实验中，默认不绑 IP 的设计误踢 **0** 次，开启 IP 绑定则 **500/500** 全部 `ip-changed` 拒绝。
- **两种会话存法排序选型**：按题目要求先比登出时效、再比存储成本。服务端有状态会话登出时效 **0 ms**、单记录实测 **291 B**（百万在线 ≈ **277.5 MiB**）；签名令牌服务端存储 **0 B**（令牌均长 **135.8 B** 在客户端）但撤销后最坏 **60000 ms**（一个 TTL）内仍有效。排序 `stateful-server-session > signed-stateless-token`，**本系统选有状态服务端会话**——即时踢人、两会话上限、指纹绑定、改密全踢都依赖服务端权威状态。

「误差不超过两成」的落实方式：三个结论里的 0/1/100% 是代码不变量与精确断言；仿真频率在 3 个固定种子下逐种子列出（互踢感染率三种子均为 100.0%、波动 0.0%；指纹 32bit 碰撞数三种子为 4/5/6，与生日期望一致；路由率三种子合并口径见 `results.json`）。微基准耗时（µs 级）受调度影响逐跑波动，只用来确认「路径本身是 Map/HMAC 量级、不是瓶颈」，不作为结论锚点。

---

## 1. 会话 id：登录生成一次，之后只续期不换 id

### 1.1 不变量落在代码的哪里

`session/src/session.mjs` 的 `createSessions` 是权威存储，约定写在文件头注释里：

- `create(userId, meta)` —— 登录路径，`id = s${++seq}-${now()}` **只在这里生成**；同时执行 `maxPerUser` 淘汰（满了踢 `expireAt` 最早的那条）。登录换新 id 也满足会话固定防护（不能沿用登录前的匿名 id）。
- `touch(id)` —— 每次请求的读时续期：校验存在且未过期后只做 `s.expireAt = now() + ttlMs; s.lastSeenAt = now()`，返回的 `sessionId` 就是入参 `id`，**没有任何重新生成 id 的语句**。
- `peek(id)` —— 新增的只读快照（不续期），给多机房路由取主库真值用，避免读路径产生写副作用。
- `destroy(id)` / `destroyAll(userId)` —— 主动登出/改密踢人，删除即失效；过期由 `touch/peek` 判定后删除或返回 null。

`session/src/service.mjs` 在存储之上包了请求边界 `createSessionService`：`login()` 把设备指纹绑定到会话记录；`request(sessionId, req)` 先 `peek` 判定、再 `touch` 续期，返回的登录状态里 `sessionId` 原样带回。测试 `session/test/service.test.mjs` 里有一条硬断言：登录拿到 id 后推进虚拟时钟、连续 50 次请求（每次 +10ms，TTL=100ms，全靠续期续命），每拍 `r.sessionId === 登录 id`。

### 1.2 故障机制的对照重建

题目描述的旧实现是「id 在每次请求时更新、并作废旧 id」。`session/src/legacy-rotation.mjs` 把这个机制重建成一个带**每用户单一当前 id 槽位**的对照服务（只用于测试/基准，生产路径不引用）：每次 `request` 都 `mint()` 新 id、`records.delete(oldCurrent)` 作废槽位上的旧 id——而那个旧 id 可能正被另一台设备持有。

`session/bench/run-session-bench.mjs` 的 Part 1 用固定种子生成 3×2000 条双设备轨迹（A/B 同账号、同型号同版本、各自安装标识；40 次交替页面请求，间隔 1–20ms 虚拟时间），同一串轨迹分别喂给两种实现，由 `session/src/replay.mjs` 的 `runTrace` 逐拍产出登录状态向量：

| 种子 | 稳定设计冲突调用 | 稳定误踢率 | 旧轮换冲突调用 | 旧轮换轨迹感染率 |
|---:|---:|---:|---:|---:|
| 20261203 | 0 / 80000 | 0.000% | 40000 / 80000 | 100.0% |
| 7 | 0 / 80000 | 0.000% | 40000 / 80000 | 100.0% |
| 4242 | 0 / 80000 | 0.000% | 40000 / 80000 | 100.0% |

50% 的请求冲突率不是随机现象：严格交替的 A/B 序列里，A 的每一次轮换都会把槽位上 B 的登录 id 作废，B 的 20 次请求全部拿着已删除的 id 被判 `conflict`——对应用户体感「换个页面就掉一次」，而且两台设备互为因果（B 重新登录又会覆盖槽位、作废 A 的 id）。稳定 id 设计下两条会话各自是独立 Map 键，`maxPerUser=2` 时 A、B 共存，24 万次调用零误踢。

### 1.3 重放两次给同样的登录状态（明文验收）

`session/src/replay.mjs` 把请求序列表示成纯数据 trace（登录步骤用 `as:'A'/'B'` 别名，调用步骤用 `ref` 引用，trace 本身不含运行时 id，可 JSON 序列化、可录制重放）。验收做了两层：

1. **整串重放**：同一条 62 步 trace（2 登录 + 60 调用，含时钟推进、机房/IP 标注）在两个等价的新服务上各跑一次，`firstDivergence` 逐拍比较状态向量（含 sessionId、authenticated、reason）→ `null`；两次回放的 `finalIds.A/B` 也相同。
2. **同服务后缀重放**：先跑登录拿到别名表，再把 60 个已认证调用组成的「已录制请求串」对**同一个服务**连续播放两遍（虚拟时钟相同），两遍向量零分歧，且每拍 `state.sessionId === 登录签发的稳定 id`。

这保证修复不引入任何依赖随机/时钟的身份漂移：同一串请求重放两次，登录状态相同。

---

## 2. 设备指纹：硬件特征之外必须有安装实例标识

### 2.1 组成与生命周期

`session/src/fingerprint.mjs`：

- `canonicalHardware({ model, osVersion, … })` 把显式给出的硬件字段做键排序、trim、小写归一，输出稳定串（键序无关、`' 17.2 '` 与 `'17.2'` 等价）。不纳入 IP、电量、时区这类易变量。
- `deviceFingerprint({ hardware, installId }) = 'dev_' + sha256('devicefp_v1|' + 规范化硬件 + '|inst=' + installId)` 前 32 hex。**`installId` 为空直接抛错**——它是组成项不是可选增强。
- `loadOrCreateInstallIdentity({ storage })` 实现生命周期：存储里有就复用（`created:false`）；没有就 `generateInstallId({bits:128})` 生成并持久化。存储接口是 `{get,set}`，生产对应 App 安装沙箱里的持久化文件/localStorage，测试注入内存 Map。**卸载重装清空存储 → 重新生成**，这正是题目说的「首次启动时生成、重装才变」。
- 旧的 `hardwareFingerprint(hardware)`（只有型号+系统版本）保留为反例对照。

`session/test/fingerprint.test.mjs` 覆盖：同硬件同 installId 同指纹；同型号同版本不同 installId 指纹不同；硬件任一字段不同即不同；首启生成/二次启动复用/换存储（重装）换新；种子 rng 下生成可复现；非字节对齐位数（76bit）的掩码边界；登记表里同指纹是同一设备、不同 installId 是两台。

### 2.2 位数由同型号设备数量定出，而不是拍脑袋

设同型号同版本队列有 N 台设备，每台独立取 b 位随机标识。任意两台撞 id 的生日近似为

```
P_coll ≈ 1 − exp(−N(N−1)/(2·2^b))
```

要求 `P_coll ≤ ε`（实验取 ε=1e-9），解出

```
b ≥ ceil(log2( N(N−1) / (2ε) ))
```

`installBitsForPopulation(N, {risk, criterion})` 直接实现这个规划（另有 `criterion:'new-join'` 即「一台新机与已有 N 台相撞」口径 `b ≥ ceil(log2(N/ε))`），并向上取整到字节可实现宽度。规划表（ε=1e-9，any-pair）：

| 同型号设备 N | 理论最少 b | 字节对齐 | b 位下碰撞概率 | 128bit 下 |
|---:|---:|---:|---:|---:|
| 1,000 | 49 | 56 | 8.87e-10 | ≈0 |
| 10,000 | 56 | 56 | 6.94e-10 | ≈0 |
| 100,000 | 63 | 64 | 5.42e-10 | ≈0 |
| 1,000,000 | 69 | 72 | 8.47e-10 | ≈0 |
| 10,000,000 | **76** | **80** | 6.62e-10 | ≈0 |
| 100,000,000 | 83 | 88 | 5.17e-10 | ≈0 |

蒙特卡洛（每格 20 万标识 × 3 种子，真实调用 `generateInstallId` + Set 去重）验证了公式的直觉：16bit 空间只有 65536 个值，20 万设备把空间占满（去重约 6.25 万）；**32bit 在 20 万规模下三种子分别出现 5/4/6 次碰撞**（与生日期望 ≈4.6 对一致）——说明「给个 32 位随机数」在热门型号队列上并不安全；48/64/128bit 在 20 万规模零碰撞；N=100 万时按规划的 72bit 与默认 128bit 各生成 100 万，碰撞均为 0。

工程默认取 **128 bit（16 字节 / 32 hex，等价 UUIDv4 熵）**：对任何可想象的同型号种群（即便 N=10⁹，按生日近似式直接算碰撞概率也只有 ~1.5×10⁻²¹，远低于 1e-9 风险线；代码里 `1-Math.exp(-x)` 在 x 小于双精度 epsilon 时归零，数值上即「可忽略」）都绰绰有余，且与仓库 `idempotency` 模块的键熵保持同一口径；需要按真实出货量收紧存储/长度时，直接用 `installBitsForPopulation(N)` 取规划值即可，函数会返回理论位与字节对齐位。

修复后的设备判定链路：两台同型号同版本手机 `hardware` 完全相同，但 `installId` 不同 → 指纹不同 → `createDeviceRegistry` 登记为两台设备。用户换新手机（新安装实例）时，新指纹不会再被认成旧手机；而旧手机上的会话属于旧指纹，按「最多两个会话/可信设备」策略独立管理，不再出现「换了手机旧手机还被当成同一台、信任沿用」的判定漏洞。

---

## 3. 多机房：会话强一致读必须固定主路由或中心化

### 3.1 模型与错误部署的确定性复现

`session/src/routing.mjs` 的 `createDcSessionTopology` 注入权威会话存储（本仓 `createSessions`），支持三种策略：

- `primary-pin` / `centralized`：每次读直接取权威存储裁决（`primary.peek`），机房本地缓存不参与授权判断，`mismatch` 恒 false。
- `nearest-cache`（题目里的错误部署）：每个机房一份独立 `Map<id,{at,snap}>`，各有自己的 `cacheTtlMs`，缓存新鲜就直接用快照、不回源、不跨机房同步；主库 `revoke` 只删权威记录，不会通知任何机房缓存。

最有说服力的是一个确定性剧本（测试 `session/test/routing.test.mjs` 与 bench Part 3 共用）：

```
t=0   office 机房读 S1，回源并缓存快照（cacheTtl=5ms）
t=5   home 机房读 S1，回源并缓存自己的快照（cacheTtl=60ms）
t=10  主库踢出 S1（互踢/改密/登出写主库）
t=11  同一时刻分别读两机房：
      office 缓存年龄 11 ≥ 5 → 过期回源 → 主库已无 S1 → 判未登录（办公室掉线）
      home   缓存年龄  6 < 60 → 旧快照仍带 future expireAt → 判已登录（回家又好了）
```

同一会话、同一时刻、两个机房给出相反登录状态——这就是「在办公室掉线、回家又好了」的精确机制：不是网络问题，是**两份互不同步、各自过期的副本对同一个强一致状态给出了不同答案**。测试断言该剧本下 `office===false && home===true` 且 home 读事件 `mismatch===true`；同一剧本换成 `primary-pin`，两机房都立即 false。

### 3.2 电池量化

3 个固定种子 × 300 条随机轨迹（两机房 TTL 从 `[5,10,30,60,120]` 随机、读请求路由随机、中段主库 revoke），每条轨迹主拓扑产生 26 次读：

| 策略 | 读总数 | 与主库真值不一致 | 不一致率 | 踢出后 stale-accept | 受控跨机房相反剧本 |
|---|---:|---:|---:|---:|---:|
| primary-pin | 23400 | 0 | 0.000% | 0 | 0 / 900 |
| centralized | 23400 | 0 | 0.000% | 0 | 0 / 900 |
| nearest-cache | 23400 | 2122 | **9.068%** | 2122 | **415 / 900 (46.1%)** |

电池里所有 2122 次不一致都是 revoke 之后机房暖缓存继续判有效（stale accept）；受控剧本用随机 TTL 复现两机房裁决相反的频率为 415/900。结论与题目取舍一致：会话细则（谁在线、id 是否有效、设备指纹、踢出状态）是安全裁决数据，**不能走就近读**；要么在路由层把会话读/写固定到主库（实现最简单、零缓存不一致，代价是主库承担全部会话读 RTT 与 QPS），要么把会话放进中心化共享存储（Redis/集中式会话服务，各机房直连同一个权威）。本仓实现选 `primary-pin` 作为默认策略，`centralized` 语义等价保留；若未来要在主路径前加缓存，只能缓存非裁决数据或配短 TTL+主动失效，不能让缓存副本独立决定登录态。

### 3.3 反例：不要按 IP 绑定会话

IP 是网络层易变量：手机从 WiFi 切到 4G/5G、办公网出口 NAT 漂移都会换公网 IP，这是高频正常操作。`createSessionService({ bindIp:false })`（默认）不把 IP 纳入裁决，只记录最近 IP/DC 供观测；`bindIp:true` 作为显式对照。500 次「登录后 IP 从 wifi-ip 变为 cellular-ip」实验：默认设计误踢 0 次；IP 绑定设计 500/500 返回 `reason:'ip-changed'`。设备连续性应由稳定 sessionId + 安装实例指纹承载，而不是 IP。

---

## 4. 两种会话存法对照：按登出时效与存储成本排序

`session/src/tokens.mjs` 实现了签名令牌（HMAC-SHA256，`base64url(payload).signature`，校验签名+`exp`，常量时间比较）作为选项 B；选项 A 是 `session.mjs` 的服务端有状态存储。bench Part 4 用真实代码测量（虚拟时钟做时效、`Buffer.byteLength(JSON.stringify(record))` 做记账、`performance.now()` 做吞吐采样）：

| 方案 | 登出时效（撤销→所有请求被拒） | 服务端每会话存储 | 百万在线服务端存储 | 客户端持有 | 即时 `destroyAll`（改密） |
|---|---:|---:|---:|---:|---|
| **有状态服务端会话** | **0 ms**（下一拍 `peek/touch` 即见删除） | **291 B**（实测代表记录） | ≈ **277.5 MiB**（291 MB 十进制，主库；多副本另计） | 一个不透明 sessionId（约 20 B） | 支持，`destroyAll` 一次删完 |
| 签名无状态令牌 | 最坏 **60000 ms**（= 访问令牌 TTL；本实验 t=10s 撤销时剩余窗口实测 50000ms，撤销当场 `verify` 仍通过，t=60s 才拒） | **0 B**（不存会话） | 0 | 令牌均长 **135.8 B** | 不支持；要即时踢需吊销名单/短 TTL+刷新，而吊销名单重新引入共享存储 |

单次操作开销（本机 Node v18.19.1，逐跑有 µs 级波动）：令牌 verify ≈ 4–5 µs、有状态 touch ≈ 0.1–0.2 µs，都远小于一次网络 RTT，不是选型决定因素。

排序规则按题目指定的两项、且把**登出时效作为安全正确性第一键**（本次事故的本质就是「该失效的会话没能立即失效/不该失效的被冲突作废」），存储成本第二键升序：

```
ranking = [stateful-server-session, signed-stateless-token]   // 确定性排序输出
selected = stateful-server-session
```

理由：本产品的会话策略包含「最多两个会话」计数与最旧淘汰、设备指纹绑定与可信设备、改密后 `destroyAll` 全踢——这些裁决都要求服务端持有权威、可即时变更的状态；令牌的无状态优势（零服务端存储、水平扩展简单）在百万会话量级只值约 278 MiB 主存，而即时踢人是硬需求。令牌方案并非不可用：常见的折中是**短 TTL 签名访问令牌 + 服务端刷新令牌/会话**，把即时吊销收敛到刷新路径；但那本质上又回到了有状态会话，只是把高频校验无状态化。这也呼应题目那句取舍：细则（细粒度服务端会话）安全但存储和校验开销大，粗（纯令牌/硬件指纹/IP 这类粗判）省事但容易误判。

---

## 5. 验收条件与证据对照

| 题目/反馈要求 | 落地位置 | 证据 |
|---|---|---|
| 会话 id 只在登录时生成一次，之后只续期不换 id；有效期内恒定，过期/登出才失效 | `session/src/session.mjs`（create/touch/peek）、`session/src/service.mjs`（login/request） | `service.test.mjs`「50 次请求 id 不变」「过期/登出失效」；bench Part 0/1，闸门 `replay`、`mutualKickBattery` |
| 修复两台设备互相顶掉（maxPerUser=2 不超限不该踢） | 稳定 id + 独立 Map 键；淘汰只在第 3 个会话登录时踢最旧 | `service.test.mjs`「两台同型号共存 20 拍」「第三会话淘汰最旧」；电池稳定设计误踢 0/240000 |
| 同一串请求重放两次给同样登录状态 | `session/src/replay.mjs`（纯数据 trace + 状态向量 + `firstDivergence`） | 整串两次 0 分歧、同服务后缀两遍 0 分歧、id 稳定；`results.json.acceptance` |
| 设备指纹含安装实例随机标识，首启生成、重装才变 | `session/src/fingerprint.mjs`（loadOrCreateInstallIdentity/generateInstallId/deviceFingerprint） | `fingerprint.test.mjs` 12 例（生命周期、复用、重装、种子复现、掩码） |
| 标识位数由同型号设备可能数量定出 | `installBitsForPopulation`（生日公式 + 字节对齐 + 风险参数） | 规划表 1e3→49b … 1e8→83b；MC 与百万规模零碰撞；`fingerprint` 闸门 |
| 同型号同版本不能被判成一台 | 指纹 = 硬件 + installId；`createDeviceRegistry` | 1 万台同型号旧指纹去重 1 vs 新指纹 10000；登记表测试 |
| 多机房不能就近读会话缓存；固定主或中心化 | `session/src/routing.mjs`（primary-pin/centralized/nearest-cache） | `routing.test.mjs` 5 例（含办公室/回家确定性剧本）；电池不一致率 0/0/9.07%、跨机房相反 0/0/415 |
| 反例：不按 IP 绑定（WiFi↔移动会掉） | `service.mjs` `bindIp` 默认 false | 500 次切网：默认误踢 0、IP 绑定拒绝 500 |
| 两种存法按登出时效与存储成本各算一次并排序选一个 | `session/src/tokens.mjs` + bench Part 4 | 0ms/291B vs 60000ms/0B；`ranking` 与 `selected='stateful-server-session'` |
| 不破坏既有自检 | 原有 `session/test/session.test.mjs` 9 例未改断言；`session.mjs` 仅 additive 扩展 | 根目录 `npm test`：**294/294 通过**（原 261 + 新增 33） |

## 6. 交付文件与复现

```
session/
├── README.md                         # 模块说明与命令
├── DESIGN.md                         # 本报告（可提交副本；artifacts/session-report.md 为同内容产物）
├── src/
│   ├── session.mjs                   # 权威会话存储（稳定 id/滑动续期/上限淘汰/全踢；additive 扩展 meta+peek）
│   ├── service.mjs                   # 会话服务：login/request/logout，指纹绑定、IP 绑定开关
│   ├── fingerprint.mjs              # 硬件规范化、安装实例标识、位数规划、碰撞概率、设备登记表
│   ├── routing.mjs                   # 多机房拓扑与三种读写路由策略、不一致度量
│   ├── tokens.mjs                    # 签名令牌对照实现 + 存储/时效记账
│   ├── replay.mjs                    # 虚拟时钟、纯数据 trace 回放、状态向量分歧比对
│   └── legacy-rotation.mjs           # 题述「每次请求换 id」旧实现的对照重建（仅测试/基准用）
├── test/
│   ├── session.test.mjs              # 原有 9 例（未改）
│   ├── fingerprint.test.mjs          # 12 例
│   ├── service.test.mjs              # 11 例（含重放验收与互踢对照）
│   ├── routing.test.mjs              # 5 例（含办公室/回家剧本）
│   └── tokens.test.mjs               # 5 例
└── bench/
    ├── run-session-bench.mjs         # 全部实验 + 验收闸门 + 报告生成（固定种子，退出码即闸门）
    ├── results.json                  # 本次完整机器可读结果
    └── BENCHMARK.md                  # 脚本生成的对照表
```

复现：

```bash
npm test                    # 全仓 294 个 node:test 用例
npm run bench:session       # 重跑全部仿真/对照，刷新 session/bench/results.json 与 BENCHMARK.md
```

实验环境：Linux 6.18 WSL2，Node v18.19.1，零第三方依赖；随机仿真全部使用固定种子的 mulberry32 与虚拟时钟，结果可复现。
