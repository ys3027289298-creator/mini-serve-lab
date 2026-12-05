# csrf

跨站请求防护：令牌生成与双提交、来源校验、精确路径白名单、第三方回调签名分流，以及把这些规则串起来的统一决策入口 `decideCsrf`。

自检：`node --test`（仓库根目录跑全部模块，本模块用例在 `csrf/test/`）。
三结论定量核验：`node csrf/verify.mjs`，结果写入 `csrf/results.json`，退出码非 0 即不变量被破坏。

## 这次事故对应的三条结论

上线统一令牌校验后，第三方支付回调全部失败，站内表单正常。原因和修法对应题面的三件事：

1. **分流依据是请求发起方（来源类型），不是 User-Agent。** 所有非读方法先过 `needsProtection`，然后 `decideCsrf` 按来源类型分两条通道：精确命中回调完整路径的请求进签名通道（`verifyCallbackSignature` 校验 HMAC-SHA256、时间窗、定长比较），其余写请求进令牌通道（同源校验会话令牌；无 Origin 时看自定义头佐证）。UA 在整条判定里不被读取——`csrf/test/csrf-scenario.test.mjs` 对全部 25 条请求换两个截然不同的 UA，决策码完全一致，伪造浏览器 UA 绕不过。

2. **白名单精确到完整路径。** `isExempt(path, list)` 现在对 `normalizePath`（去 query/fragment、补前导斜杠、去根外末尾斜杠）后的路径做全等比较，不再做前缀匹配。事故配置把共享前缀 `/pay/callback` 写进白名单，于是回调 `/pay/callback/notify` 和内部接口 `/pay/callback/internal/refund` 都被放行。修复后白名单只含 `/pay/callback/notify`：回调凭有效签名放行，内部接口留在令牌通道、无令牌被拒（`DENY_TOKEN_MISSING`）。`isLegacyPrefixExempt` 和 `isNaivePrefixMatch` 保留旧口径，只用于在核验里对照复现事故。

3. **缺失 Origin 不一刀切拒绝，看其它佐证。** `Origin` 头缺失时，`findCustomEvidence` 检查 `x-requested-with`、`x-csrf-token`、`x-client-id` 等自定义头：浏览器跨站简单请求带不上自定义头，所以有佐证说明它不是浏览器简单请求，继续走令牌校验；有佐证但令牌失败仍拒绝（`DENY_NO_ORIGIN_TOKEN_INVALID`）；无 Origin 且无任何佐证则 fail-closed（`DENY_NO_ORIGIN_NO_EVIDENCE`）。固定流里 3 个老客户端（L01-L03）因此被救回放行，2 个无佐证/坏令牌请求（L04、L05、外加伪装 UA 的 A03）仍被拒。

## 判定顺序（decideCsrf）

```
method 是 GET/HEAD/OPTIONS                 -> ALLOW_READ
path 精确命中 callbackPaths                -> 校验回调签名
                                             有效 -> ALLOW_SIGNATURE
                                             失败 -> DENY_SIGNATURE_*（不回退令牌通道）
其余写请求：
  有 Origin 且 host === policy.host        -> 令牌通过 ALLOW_TOKEN_SAME_ORIGIN，否则 DENY_TOKEN_*
  有 Origin 但 host 不匹配                   -> 令牌通过 ALLOW_TOKEN_CROSS_ORIGIN，否则 DENY_CROSS_ORIGIN_NO_TOKEN
  无 Origin：
    有自定义头佐证                          -> 令牌通过 ALLOW_TOKEN_NO_ORIGIN_EVIDENCE，否则 DENY_NO_ORIGIN_TOKEN_INVALID
    无自定义头佐证                          -> DENY_NO_ORIGIN_NO_EVIDENCE
```

决策是纯函数：令牌库、时钟、密钥全部由 `policy` 注入，路径里没有随机数和 `Date.now()`。同一串请求重放任意次，决策序列一致；防重放靠签名里的时间戳窗口（默认 5 分钟，`policy.now` 可注入），不在决策路径上持有会改变后续判定的去重状态，否则第二次重放同一串请求会得到不同结果。

## 令牌方案对照与选型

题面要求对照同步令牌与双重提交，各算一次安全性与存储成本，按这两项排序。`compareTokenSchemes` 给出排序，`csrf/src/scenario.mjs` 的攻击矩阵对真实校验函数（`createTokenStore().verify` 与 `doubleSubmit`）跑 4 条攻击：

| 方案 | 安全分（机制属性） | 服务端存储（1 万活跃会话、64 字符令牌） | 攻击矩阵挡住 |
|---|---:|---:|---:|
| 同步令牌 `synchronizer-token`（选用） | 100 | 640000 字节（约 625 KiB） | 4/4 |
| 双重提交 `double-submit` | 30 | 0（令牌在客户端 cookie） | 2/4 |

双提交挡不住攻击矩阵里的两种：攻击者经子域/cookie 注入把 cookie 令牌设成已知值并在头里回显同值（`doubleSubmit(a,a)` 通过）；令牌轮换后重放旧的 cookie/头配对，因为服务端没有令牌状态，相等判定仍通过。同步令牌的令牌存在服务端会话存储里，这两种都被拒。排序口径是安全分降序、存储成本升序，首选同步令牌；万级会话下约 625 KiB 的额外存储相对于“防护被绕过即失效”的差距可以接受。`doubleSubmit` 与 `createToken` 保留并继续受测试覆盖，作为无服务端会话场景的备选。

## 混合流与三个数

`csrf/src/scenario.mjs` 定义固定的 25 条混合来源请求（每条带手写期望决策码）、固定密钥/时间戳/令牌，以及 `analyzeScenario()` 指标汇总和 `runHttpReplay()` 真实 HTTP 两轮重放。`csrf/verify.mjs` 运行后输出的三个结论数（与手写参考值的相对误差均为 0%，容差带 20%）：

- 分流依据：`initiator-source-type`（code=1），25/25 逐条符合 = 100%；三轮纯函数重放序列一致，真实 HTTP 两轮状态/决策一致且与纯函数一致。
- 白名单精度：精确完整路径 `precision=100% recall=100%`，误放 0；同一批路径上事故期前缀口径 `precision=33.3%`（误放 `/pay/callback`、`/pay/callback/internal/refund`），朴素 `startsWith` 为 25%（再误放 `/pay/callback-admin/rotate-key`）。题面点名的回调/内部接口一对：精确匹配下内部接口 `exact=false`，旧前缀口径 `legacyPrefix=true`。
- 缺失来源判定：6 条写请求无 Origin 用例 6/6 正确 = 100%；自定义头佐证救回 3（L01-L03），拒绝 3（A03、L04、L05），误放 0、误拦 0。

机器可读的完整数值在 `csrf/results.json`（含逐条判定、容差检查、攻击矩阵、HTTP 两轮明细）。

## 导出

- 令牌：`createToken(hash, seed)`、`generateToken(bytes?)`、`createTokenStore()`、`doubleSubmit(cookie, header)`
- 来源：`checkOrigin(origin, host, opts)`、`parseOriginHost(origin)`、`findCustomEvidence(headers, names?)`、`normalizeHeaders`
- 方法/白名单：`needsProtection(method)`、`normalizePath(path)`、`isExempt(path, list)`（精确）、`isLegacyPrefixExempt`、`isNaivePrefixMatch`（对照）
- 回调签名：`signCallbackRequest`、`verifyCallbackSignature`、`canonicalCallbackString`、常量 `CALLBACK_SIGNATURE_HEADER` / `CALLBACK_TIMESTAMP_HEADER`
- 决策与选型：`decideCsrf(req, policy)`、`ROUTING_BASIS`、`DECISION`、`compareTokenSchemes`、`TOKEN_SCHEME_CHOICE`、`withinTolerance`
- 场景核验：`csrf/src/scenario.mjs` 的 `buildStream`、`createScenarioPolicy`、`analyzeScenario`、`runHttpReplay`
