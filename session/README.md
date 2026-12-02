# session

会话与设备身份模块：稳定会话 id、设备指纹（硬件特征 + 安装实例标识）、多机房读写路由，
以及有状态会话与签名令牌的对照。设计结论与实测证据见 [`DESIGN.md`](./DESIGN.md)
（产物副本在仓库外的 `artifacts/session-report.md`）。

## 运行自检

```bash
npm test                       # 根目录跑全仓 node:test（当前 294 个用例全过）
node --test session/test/      # 只跑 session 模块（42 个用例：原有 9 + 新增 33）
npm run bench:session          # 重放/互踢/指纹碰撞/机房路由/存法对照实验，生成 bench/results.json 与 BENCHMARK.md
```

## 源文件

| 文件 | 职责 |
| --- | --- |
| `src/session.mjs` | 权威会话存储 `createSessions`：登录时生成一次 id、读时滑动续期不换 id、`maxPerUser` 淘汰最旧、`destroy/destroyAll`；`peek` 只读快照 |
| `src/service.mjs` | `createSessionService`：`login/request/logout/logoutAll` 请求边界；绑定设备指纹；`bindIp` 开关（默认 false，IP 绑定是题目反例） |
| `src/fingerprint.mjs` | 硬件特征规范化、`deviceFingerprint = sha256(硬件 + installId)`、安装标识 `loadOrCreateInstallIdentity`（首启生成/重装才变）、`installBitsForPopulation` 按同型号 N 与风险 ε 定位数、碰撞概率、`createDeviceRegistry` |
| `src/routing.mjs` | `createDcSessionTopology`：`primary-pin` / `centralized`（正确，强一致）与 `nearest-cache`（错误部署对照）三种路由及不一致度量 |
| `src/tokens.mjs` | HMAC-SHA256 签名令牌签发/校验（对照存法 B），登出延迟与存储字节记账 |
| `src/replay.mjs` | 虚拟时钟、纯数据请求 trace、`runTrace` 登录状态向量、`firstDivergence` 重放比对 |
| `src/legacy-rotation.mjs` | 题述「每次请求轮换 id、单用户槽位作废旧 id」旧实现的对照重建，仅供测试/基准 |

## 三条不变量

1. 会话 id 在有效期内恒定：只在登录 `create` 时生成一次，`touch` 只续期；只有过期或主动登出才失效。
2. 设备身份 = 硬件特征 + 安装实例随机标识；标识位数按同型号设备可能数量用生日界 `b ≥ ⌈log₂(N(N−1)/(2ε))⌉` 定，工程默认 128 bit。
3. 会话强一致读固定路由主库或中心化存储，不走各机房独立过期的就近缓存；不按 IP 绑定会话。

## 测试

- `test/session.test.mjs`：原有 9 例（未改断言）。
- `test/fingerprint.test.mjs`、`test/service.test.mjs`、`test/routing.test.mjs`、`test/tokens.test.mjs`：新增 33 例，
  含「同一串请求重放两次登录状态向量完全相同」「两设备交替 20 拍零误踢」
  「办公室/回家两机房裁决相反」「同型号指纹坍缩与修复」等关键验收。
