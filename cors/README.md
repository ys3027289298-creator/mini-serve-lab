# cors

跨域模块：来源匹配、预检、凭据、通配符限制，以及三结论策略层
（白名单精确回显规则、预检缓存时长推导、头部生成位置选型）。

## 自检与核验

```bash
npm test                 # 全仓 node --test（含 cors/test/cors.test.mjs 与 cors-policy.test.mjs）
npm run verify:cors      # 三结论定量核验 + 同批请求重放两次响应头一致性，写出 cors/verification-results.json
node cors/verify.mjs     # 同上，直接运行
```

`verify.mjs` 退出码非 0 即不变量被破坏；它会：

1. 用 14 条正反例批次钉死来源匹配规则（精确 / 一级子域通配 / 多级拒绝 / 后缀伪造 / 空来源 / 协议差异 / `*`+凭据 fail-closed）；
2. 校验 `Access-Control-Max-Age = 300` 由「配置变更间隔 3600s / 安全系数 12」推导，并用确定性事件模拟比较 600/300/60 三档缓存的陈旧滞后（3 个种子，偏差均在 ±20% 内）；
3. 按 `(配置散落度, 排错难度)` 给「应用内生成 / 网关统一生成」打分排序，复现网关+应用双写的重复 ACAO 头（纯模型 + 真实 HTTP 双写对照服务）；
4. 起真实 `node:http` 服务，把同一批请求重放两轮，断言 CORS 响应头快照逐键一致、每个命中响应只有一个 `access-control-allow-origin` 头行。

## 三个结论（摘要）

| # | 结论 | 取值 | 依据 |
|---|------|------|------|
| 1 | 允许来源匹配规则 | `whitelist-exact-echo`（规则码 1）：`ACAO === 请求 Origin` 且命中白名单（精确条目 + 一级子域 `*.a.com`）；带凭据禁用 `*`，回显具体来源并加 `Vary: Origin` | `cors/src/cors.mjs#matchOrigin`、`#preflightHeaders`；14 例批次误放 0 |
| 2 | 预检缓存时长 | `Access-Control-Max-Age: 300` 秒 = 配置变更间隔 3600s / 12（旧硬编码 600s 是“太长”基线，保留为上限）；严格短于变更间隔 | `#derivePreflightMaxAge`；滞后模拟 300s 档最坏滞后约 300s，较 600s 档减半，跨种子波动 0% |
| 3 | 头部生成位置 | **应用内 CORS 中间件唯一生成**（位置码 1）；网关只透传，不写任何 `Access-Control-*` 头（配置样例见 `gateway/nginx-cors.example.conf`） | 打分：应用 (散落度 1, 排错难度 2) 优于网关 (1, 4)；双写态 (2, 5) 为事故根因；双写复现 2 个 ACAO 原始头行 |

完整证据见 `verification-results.json` 与 `../artifacts/cors-report.md`、`../artifacts/conclusions.json`。

## 用法

```js
import { createCorsMiddleware, preflightHeaders } from './cors/src/cors.mjs';

const policy = {
  allowed: ['https://a.com', 'https://api.a.com', '*.a.com'],
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: true,          // 白名单不含裸 '*' 时合法
  maxAgeSeconds: 300,          // 缺省即 PREFLIGHT_MAX_AGE_SECONDS
};

// 接到 node:http
const server = http.createServer(createCorsMiddleware(policy, (req, res) => {
  res.end('ok');
}));
```

配置校验 `validateConfig({ allowed: ['*'], credentials: true })` 返回
`{ ok: false, reason: 'wildcard_with_credentials' }`；中间件构造时遇到该非法配置直接抛错（fail-fast），
纯头构建函数则返回空头映射（fail-closed），不会发出 `*` + 凭据这种会被浏览器拒绝的组合。
