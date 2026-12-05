# cookie

Cookie 序列化/解析与前缀约束（`src/cookie.mjs`）之外，本模块新增跨站进入会话整改的
策略、浏览器 Cookie 罐模型、确定性事故仿真与两成误差核算：

- `src/jar.mjs`：域匹配（含更具体子域优先）、RFC 6265 路径匹配、SameSite 三种模式的
  携带判定、同名 Cookie 覆盖与排序；`CookieJar` 模拟浏览器侧存储与请求头生成。
- `src/policy.mjs`：进入方式分类（站外链接/站内跳转/直接进入）、交付属性
  （`SameSite=Lax` + `Domain=<可注册顶级域>` + `Path=/`）、写请求闸门
  （复用 `../../csrf` 的双提交令牌与 Origin 校验）、两成误差核对与轨迹哈希。
- `src/storage-options.mjs`：两种替代存法的可执行对照——浏览器存储 + 自动附头
  （按源隔离）与 HMAC 签名令牌 + 请求头（签发/验签/过期/刷新/吊销），
  以及跨站可用性 × 实现成本的加权排序与权重敏感性。
- `src/entry-sim.mjs`：固定时钟、无随机的端到端仿真。把同一串跨站进入字符串
  （`PRIMARY_ENTRY_STRING`）跑过 8 个旅程阶段，分别复现 Strict 首因、域分裂、
  路径错误与叠加事故，再核算三个结论、重放一致性与 15 条不变量。
- `verify.mjs`：一键复跑，输出人读摘要并把证据写到仓库根 `artifacts/cookie-*.json`，
  不变量失败时退出码 1。

## 运行

```bash
node --test                         # 全仓 517 例（含本模块 49 例：原 12 + 新增 37）
node cookie/verify.mjs              # 仿真 + 三结论核算 + 15 条不变量，退出码 0
npm run verify:cookie               # 同上
```

## 三个结论（数值均由 `cookie/verify.mjs` 当场算出）

1. 模式的取值：`SameSite=Lax`（编码 1；Strict=0、None=2）。6 上下文 × 3 模式的
   引擎判定与规格表 18 项全一致；Lax 对需求向量违反数为 0（Strict 1、None 2）；
   跨站顶层 GET 落地携带率 1.0，跨站写泄漏率 0。
2. 域的划分：统一到可注册顶级域 `Domain=example.com`（域作用域个数 1），
   www/login/m/api 五台主机覆盖 5/5；端到端轨迹中固定剖面只有 1 个 sid，
   域分裂剖面出现 2 个 sid（www 取 `s1-*`、login 取 `s2-*`）。
3. 路径的设置位置：`Path=/`（层级深度 0）。15 条业务页面路由覆盖 15/15；
   事故值 `/api/auth/session`（深度 3）对页面路由覆盖 0/15；两套路径匹配
   在 14 组边界对上零分歧。

同一串进入字符串独立重放两次与同一世界连续重放两遍，轨迹 SHA-256 相同
（`639d828d…b7824fb`），固定剖面 8 个阶段登录状态全部为 `u1`，第二次重放零新会话。

## 选型对照

两种替代存法在 3×3 页面源×API 主机矩阵上的跨站可用性：签名令牌 9/9=1.0，
浏览器存储 3/9=0.333（标识只种在登录源）；实现成本估算 32h 对 19h。
按可用性权重 0.6、成本 0.4 加权，签名令牌 0.600 对浏览器存储 0.363 排第一，
权重在 0.40–0.80 区间与成本 ±20% 冲击下赢家不变。两种存法都不能附加到
跨站顶层文档导航，所以本次事故的主修复仍是 Cookie 的 Lax + 顶级域 + 根路径；
签名令牌作为 API/SPA 与跨域客户端通道的选型。

## 关键导出（供探针脚本使用）

```js
import { CookieJar, sameSiteAllows, registrableDomain } from './cookie/src/jar.mjs';
import { runProfile, replaySameEntryTwice, runVerification, buildConclusions } from './cookie/src/entry-sim.mjs';
import { chooseStorageOption, measureStorageUsability, createTokenAuthority } from './cookie/src/storage-options.mjs';
```

`runVerification()` 返回 `{ ok, conclusions }`；`node cookie/verify.mjs` 的退出码与
`ok` 一致，机器可读结论在 `artifacts/cookie-conclusions.json`。
