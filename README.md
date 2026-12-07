# mini-serve-lab

服务端开发方向的模块集合。每个子目录是一个独立模块，`node --test` 跑全部自检。

## 响应头事故链路（Content-Type / 协商 / 字符集 / 压缩）

安卓客户端因响应头与实际内容不一致大面积闪退的那次事故，修复集中在一条统一出口链路上：

- `contenttype/` — 类型解析、质量值，以及出口侧「序列化方式 → Content-Type」的唯一映射与字符集归一。
- `negotiate/` — Accept / Accept-Encoding 解析、质量排序、通配选择。
- `charset/` — 出口统一 `utf-8`；数据库里 3 万多行 GBK 历史数据读入时转码。
- `compress/` — 算法选择与 1024 阈值；真实 gzip 压缩后由压缩层改写 `Content-Length`。
- `chunked/` — Buffer 级分帧，作为不声明长度时的 chunked 路线。
- `egress/` — 统一出口 `buildResponse()`：协商 → 序列化 → 类型跟随内容 → utf-8 → 压缩/分帧 → 出口断言（`verifyEgress` / `assertEgress` / `assertJsonSuccess`）；协商不通过返回 `415` + `Allow`。

验证：

```bash
npm test                      # 全量自检（780 项）
npm run test:egress           # 事故链路相关模块的聚焦自检
npm run bench:egress          # 端到端事故复现（41 项检查，退出码非 0 即有不变量被破坏）
```
