# preload

预加载业务模块：资源提示、优先级、去重、取消，以及 386 元境外流量账单事故后的两道收口——

1. **计费网络判断统一到业务层**：`resolveNetworkBilling()` 用同一个函数盖住安卓 / iOS / 浏览器三端差异，`preloadNetworkGate()` / `decidePreload()` 执行「只有确定不计费才发起预取」，信息缺失一律 fail-closed。
2. **清单宽度按算式收窄**：`selectPreloadManifest()` 用 `widthScore = firstHopProbability * pageBytes`，严格超过阈值才留；首跳概率由埋点算出（`firstHopRate` / `firstHopTable`），样本不足的页面一律剔除。
3. **结果落配置表**：`buildManifestConfig()` / `manifestConfigRows()` / `renderManifestConfigSql()` 产出与线上 `preload_manifest_config` 结构一致的配置载荷与 DDL。
4. **收益差值可算**：`prefetchBenefit()` / `manifestBenefit()` / `breakEvenTimeValueCnyPerHour()` 量化「省下的首跳等待 − 多花的流量成本」，计费网络下该差值必然为负。

## 自检

```bash
node --test preload/                 # 本模块全部用例（原有 11 + 事故回归 51）
node --test                          # 仓库全量 781 个用例
node preload/scripts/preload-billing-incident-demo.mjs   # 事故复现实验（26 项不变量）
```

复现脚本使用固定数据集、无随机数，实跑后写出：

- `artifacts/preload-billing-incident.json` —— 全部数字与不变量；
- `preload/config/preload-manifest.config.json` —— 清单配置表载荷（本次生成结果：2 页 / 1.2MB）；
- `preload/config/preload-manifest-config.sql` —— 配置表 DDL 与生效行 INSERT。

## 关键 API

| 函数 | 作用 |
| --- | --- |
| `hints / dedupe / schedule / shouldStop` | 原有资源提示、去重、优先级限流、上下文取消谓词（行为不变） |
| `classifyAndroidNetwork` | 安卓明确计费标志：`isActiveNetworkMetered` 或 `NET_CAPABILITY_NOT_METERED` |
| `classifyIosNetwork` | iOS 只有网络类型：`wifi`→推断不计费，`cellular/4G/5G`→推断计费 |
| `classifyWebNetwork` | 浏览器无计费接口，`saveData` 也不能当不计费证据，恒为 `unknown` |
| `resolveNetworkBilling` | 三端唯一收口，返回 `{ status: unmetered\|metered\|unknown, basis: explicit\|inferred\|none }` |
| `preloadNetworkGate / decidePreload` | 网络门禁 + 页面隐藏总决策；默认允许 iOS 推断的 unmetered，`allowInferredUnmetered:false` 可只认明确标志 |
| `legacyAndroidPreloadGate` | 事故旧安卓门禁对照（永远放行、`enforced:false`），仅供复盘 |
| `firstHopRate / firstHopTable` | 埋点首跳概率：`hops / samples`；会话流汇总 |
| `selectPreloadManifest` | 样本门槛 → 概率合法 → `p*bytes > threshold` 裁切、排序、排名与优先级 |
| `buildManifestConfig / manifestConfigRows / renderManifestConfigSql` | 配置表结构、行、SQL |
| `prefetchBenefit / manifestBenefit` | 收益差值账（等待价值 − 流量成本） |
| `buildWindowTimeline` | 把计划确定性铺到第 3~11 秒的 8 秒窗口 |
| `planPreload / executePreloadPlan` | 端到端编排：上下文 → 门禁 → 清单 → 计划；拦截时零字节、不调 loader |

## 事故数字闭环（固定复现样本）

- 旧管线：首页 1.8MB + 全量清单 13 页 310.2MB = **312MB**，按账单隐含单价 `386/312 ≈ 1.237 元/MB` 恰为 **386 元**，时间戳全部落在第 3~11 秒。
- 修复后：埋点 5000 个首页会话中首跳集中在消息中心（p=.46，620KB）与订单（p=.40，580KB），宽度分 285,200 / 232,000 超过阈值 150,000；其余 10 个重页面得分 ≤112,000 被宽度阈值剔除，新活动页仅 12 个样本被样本规则剔除。
- 同样 8 秒：首页 + 收窄清单 = **3.0MB**（104 倍缩减），覆盖 86% 的首跳会话；若仍在原境外计费网络，统一门禁直接拦截全部预取，只剩首页 1.8MB。
