# vary

缓存的变化维度：声明、合并、匹配、建键、边界审计与声明收敛。

`node --test` 跑自检：`node --test vary/test/vary.test.mjs`，全仓库 `npm test`。

## 要解决的问题

首页响应没有声明任何 `Vary`，而内容实际依赖 `Accept-Language`（语言）和
`X-Device-Type`（设备类型）两个请求头。缓存只按地址存时，第一个访问者是中文用户，
整份缓存就定成中文，海外英文用户刷新时偶尔命中中文副本。

缓存键必须覆盖所有影响响应的请求头，写成式子：

```
K(url)            = url
K(url, H, D)      = url ‖ ⋃_{h ∈ D} ( h = 值(H[h]) )
D                 = 所有“取值变化会让响应内容变化”的请求头
```

`D` 里有 `accept-language`、`x-device-type`，没有 `x-user-id`：首页是公共内容，
换用户标识页面不变。

## API（`vary/src/vary.mjs`）

基础声明与匹配（原有）：

- `parse(header)`：解析 `Vary` 头为小写维度数组；`*` 单独返回 `['*']`。
- `merge(existing, incoming)`：多层代理追加维度，去重排序；任一方为 `*` 则结果为 `*`。
- `matches(varyHeader, a, b)`：两个请求在声明维度上取值相同才允许共用缓存；`*` 永不匹配。
- `missing(varyHeader, headerNames)`：找出响应依赖但没有声明进 `Vary` 的头。

建键与取值（新增）：

- `readHeader(headers, name)`：大小写不敏感读头，支持普通对象和带 `get()` 的 `Headers` 对象。
- `dimensionValue(headers, name)`：取维度头并去首尾空白；头缺失返回空串。
- `normalizeDims(vary)`：`Vary` 字符串或维度数组统一成小写、去重、排序的数组。
- `formatVary(vary)`：生成对外声明的 `Vary` 头值。
- `buildCacheKey(url, headers, vary)`：按上面的式子生成复合缓存键；维度值做 `encodeURIComponent`；
  维度为空时键退化为 `url`；`Vary: *` 直接抛错（通配响应不能构造可共享键）。

维度边界与复查（新增）：

- `auditDimensions(candidates, probe, samples)`：对每个候选头取若干值，用 `probe(header, value)`
  得到对应内容；内容出现差异则 `changesContent: true`。
- `contentDimensions(audit)`：只保留内容随其变化的头，这就是应该进 `Vary` 的最小维度集合。
- `headerChangesContent(probe, name, values)`：单个头的边界判定。
- `evaluateDimensionChange({ baselineRatio, currentRatio, threshold = 0.2 })`：
  命中率下降幅度 `drop = baselineRatio - currentRatio`，`drop > 0.2`（超过两成）时
  `reviewRequired: true`，要求复查维度设计。浮点噪声在 `1e-9` 容差内按边界处理，
  正好两成不触发。
- `DIMENSION_REVIEW_DROP`：阈值常量 `0.2`。

声明单一来源（新增）：

- `declarationDrift(appVary, gatewayVary)`：比对应用与网关两处声明，返回
  `{ consistent, missingAtGateway, extraAtGateway }`。`missingAtGateway` 是应用声明了、
  网关维度表漏掉的头（网关会按缺维度的键存，重新串内容）；`extraAtGateway` 是网关私自
  加入的头（命中率被无谓压低）。
- `gatewayDimensions(appVary)`：网关透传时直接采用应用声明的维度；`*` 抛错。

## 维度取舍

维度多则内容隔离准，但键的基数变大、命中率下降。判定一个头该不该进维度，只看一件事：
这个头变化之后响应内容会不会变。用户标识、鉴权凭证这类标识身份的头不改变公共页面内容，
放进维度会让每个请求接近一个新键；把所有请求头都塞进去是极端反例，等价于每请求一个缓存键。
