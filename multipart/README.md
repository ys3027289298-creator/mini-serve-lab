# multipart

多部分表单（`multipart/form-data`）上传解析：边界提取、请求头大小写无关查找、
段切分与部分数量上限、字段/文件分离、大小限制。零依赖，纯 Node ESM。

## 事故对应的三个结论

1. **边界提取规则**：`Content-Type` 里的 `boundary` 参数兼容两种写法——
   `boundary=abc` 与 `boundary="a b"`；**去掉外层双引号（并还原 `\"`/`\\`
   转义）之后的值才是真正的边界**，请求体分隔符是 `--` + 该真实值。
   参数名 `boundary` 本身大小写不敏感。参数不存在返回 `null`，值为空返回 `''`，
   调用方按「没有可用边界」拒绝切分（空边界切不出任何段，正是事故现象）。
2. **请求头名查找方式**：HTTP 头名大小写不敏感（RFC 7230），代理可能把
   `content-type` 改写成 `Content-Type`。必须用 `getHeader(headers, name)`
   大小写无关地查（普通对象按键小写归一、`Headers` 用其自带的大小写不敏感
   `get()`，另支持 `Map` 与 `[name, value]` 数组），**不能**写
   `headers['content-type']` 直接下标访问。
3. **部分数量上限**：`DEFAULT_MAX_PARTS = 100`，`splitParts` 与
   `parseMultipartRequest` 都会在第 101 个有效段时拒绝
   （`MultipartLimitError` / `reason: 'too_many_parts'`）；可通过
   `{ maxParts }` 覆盖。恰好 100 段放行。

解析严格度按调用方可控性取舍：本接口面对任意客户端与中间代理（调用方不可控），
因此采用「引号/裸值两种都接受」的宽松超集，而不是只按规范 quoted-string
严格解析；两种写法在参数切分后无歧义，兼容代价只是一个小扫描器。

路由反例：是否走 multipart 文件解析由 `Content-Type`/边界决定，而不是看请求体
里「有没有文件」。`application/x-www-form-urlencoded` 纯表单走
`parseFormRequest` 的 urlencoded 分支；只有字段的 `multipart/form-data`
解析后 `files` 为空、字段进 `fields`，不会被误带进文件分支。

## API

```js
import {
  boundaryOf,            // (contentType: string) => string | null  去引号后的真实边界
  getHeader,              // (headers, name) => string | null         大小写无关取头
  contentTypeOf,          // (headers) => string | null
  boundaryFromHeaders,    // (headers) => string | null
  splitParts,             // (body, boundary, { maxParts = 100 }) => Part[]
  classify,              // (parts) => { fields, files }
  checkLimits,            // ({ fields, files }, { maxFile=1024, maxTotal=4096 }) => { ok, over, total }
  parseUrlEncoded,        // (body) => Record<string,string>
  parseMultipartRequest,  // ({ headers, body }, { maxParts, maxFile, maxTotal }) => Result
  parseFormRequest,       // ({ headers, body }, options) => Result  按 Content-Type 分流
  MultipartLimitError,    // code='TOO_MANY_PARTS'，带 count/maxParts
  DEFAULT_MAX_PARTS,      // 100
} from './src/multipart.mjs';
```

`parseMultipartRequest` 成功返回
`{ ok:true, reason:'parsed', kind:'multipart', contentType, mediaType, boundary,
partCount, fields, files:[{name,filename,type,size}], limits }`；
失败返回 `{ ok:false, reason }`，`reason` 为
`missing_content_type | not_multipart | boundary_unavailable | too_many_parts |
limits_exceeded`。结果全部是 JSON 可序列化纯数据，同一份请求重放任意次结果一致。

## 自检与取证

```bash
node --test                                    # 全仓 501 例全部通过
node --test multipart/test/multipart.test.mjs  # 模块原有 11 例
node --test multipart/test/multipart-ext.test.mjs  # 本次新增 21 例
node multipart/replay.mjs                      # 重放矩阵，写 artifacts/multipart-replay.json
npm run replay:multipart
```

- `multipart/test/multipart-ext.test.mjs`：引号/转义/大小写矩阵、上限边界、
  纯表单反例、重放哈希一致，以及真实 `node:http` 服务上带引号边界请求重试两次
  结果相同的端到端用例。
- `artifacts/conclusions.json`：三个结论的规则、实测计数与容差核对。
- `artifacts/multipart-replay.json`：事故请求两次解析的深相等与 sha256、
  12 组头大小写×引号写法矩阵、4 种头容器、上限边界计数、反例证据，以及旧正则
  在同一请求上取空/切出 0 段的对照。

## 实现路线对照

- **自己解析请求体（本模块）**：零依赖、行为完全可控、结果可确定性重放；
  代价是边界/引号/转义/分帧等边界情况都要自己覆盖（见扩展测试）。
- **成熟中间件（busboy / multer / formidable）**：省事，边界提取与头解析
  由库内部按规范完成，天然规避本类引号/大小写问题；但引入依赖，且仍要检查
  所用版本是否存在同类缺陷、以及上层是否又自己用小写下标取 `content-type`
  或手写边界正则（bug 往往出在库外的粘合代码）。本模块的修复点正是这些粘合处。
