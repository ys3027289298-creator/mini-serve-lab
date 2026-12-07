# gate

健康门：实例权重、熔断、恢复探针与可用性判定。

事故复盘后的子系统分层：

- `src/gate.mjs` — 原始四原语 `weight/trip/probe/avail`：事故前的全局绝对数阈值（3）与单实例探针模型，原有自检保持不变。
- `src/window.mjs` — 固定锚点统计窗口：桶边界 `anchor + floor((t-anchor)/windowMs)*windowMs` 只由事件时间决定，判定路径不读时钟、不用随机数，同一故障重放两次判定一致。
- `src/zoned.mjs` — 分区比例熔断：按可用区统计 `失败实例数 / 该区实例数 >= ratioThreshold`（标定值 0.5）只熔该区；恢复探针 `proportionalProbe` 要求至少探通 `ceil(probeRatio*区实例数)`（默认 0.3）个实例，`selectProbeTargets` 按失败优先、字典序补齐做确定性取样。
- `src/global.mjs` — 全局绝对数门（`failThreshold=3`，全舰队一个桶）+ 固定单实例探针，作为“全局 vs 分区”的对照实现，与分区门共用同一窗口口径。
- `src/replay.mjs` — 确定性日志重放驱动器，请求条目与探针条目按时间排序驱动，`sameTrace` 可校验双跑一致性。
- `src/history.mjs` — 固定种子（20261208）的过去半年故障记录生成器：20 实例 / 3 可用区（a=6，b=c=7），含 51 起抖动（含 3 起跨区小抖动）、14 起真实 outage（含 2026-12-08 头条）。
- `src/calibrate.mjs` — 阈值档标定（全召回约束下取误熔断最少，并列比延迟/阈值）、窗口快慢成本核算、两策略历史重放对比。
- `src/incident.mjs` — 头条事故的确定性重放场景：分区比例门轨迹（a 区一次熔断、154.1s 比例恢复）与全局门 40 分钟级联周期重建。
- `data/history-6m.json` — 生成的半年标注记录夹具（由 `scripts/gen-history.mjs` 产出，测试校验其与生成器一致）。
- `scripts/gen-history.mjs`、`scripts/compare.mjs` — 重新生成记录；运行标定与对比并写出仓库根 `artifacts/gate-comparison.json` 与 `artifacts/gate-analysis.md`。

```bash
npm test                        # 全量 node --test（gate 下含窗口/分区/全局/确定性/标定测试）
node gate/scripts/gen-history.mjs   # 重新生成 gate/data/history-6m.json
node gate/scripts/compare.mjs       # 标定 + 全局/分区对比，刷新 artifacts 下的 JSON 与中文报告
```

实测结论（固定种子记录）：阈值 0.5 是唯一“零误熔断且零漏判”的档位；全局绝对数门抖动误判率 8/51=15.7%、爆炸半径 20 实例，分区比例门 0/51=0%、爆炸半径 ≤7 且头条只熔 a 区（6 实例）。完整推导与表格见 `../artifacts/gate-analysis.md`。
