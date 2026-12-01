# validate

schema 驱动的请求体校验：一份 schema 同时用于**校验**和**文档生成**，替代散在各 handler 里的重复规则。
`node --test` 跑自检；`node src/bench.mjs` 跑双引擎基准；`node scripts/verify-bound.mjs` 复核耗时上界。

## schema 形态

```js
const schema = {
  type: 'object',
  fields: {
    name: { type: 'string', rules: [required(), len(3)] },
    orders: {
      type: 'array', minItems: 1,
      items: {
        type: 'object',
        fields: {
          id: { type: 'number', rules: [required(), int()] },
          items: { type: 'array', items: { /* 递归节点 */ } },
        },
      },
    },
  },
};
validate(schema, body);
```

节点字段：`type`（object/array/string/number/boolean/any）、`rules`、`fields`、`items`、
`strict`（节点级覆盖）、`minItems`/`maxItems`、`desc`（进文档）。

## 一、错误路径格式

段与段之间用点连接，数组元素按下标段表示，即「字段名.下标.字段名」：

```
orders.1.items.0.sku
```

根对象字段无段前缀；未知字段路径落在该字段本身（`rule: 'unknown'`）。
错误按路径字典序（同段数字按数值）排序，同路径按规则声明序，因此
**同一请求体校验两次得到完全相同的错误集合**（`test/schema.test.mjs` 含 200 组随机模糊双引擎对拍）。

## 二、性能：成本模型、上界与两种实现

成本模型：`T = N(元素数) × R(每元素规则数) × t(单条规则耗时)`。
R 随字段数增长，是三项里最容易被忽略的一项；t 由基准对 N 做最小二乘、斜率除以 R 得到。

两种实现，同一份 schema 各跑一次、按耗时排序选择（`bothEngines` 对拍错误集合）：

| 实现 | 做法 | 实测 t（本机 Node 18） |
| --- | --- | --- |
| `engine: 'field'`（默认） | 规则挂字段上，递归解释执行 | ~50–100 ns/规则 |
| `engine: 'table'` | 先编译成判定表（`compile(schema)`），扫描时按模式路径查表 | ~100–270 ns/规则，表可跨请求复用 |

本机基准结论是 field 引擎更快（无编译/查表开销），table 引擎的价值在编译一次、高频复用时摊薄成本。

**耗时上界（N=8000 元素）**：R=11 场景 56ms、R=40 宽表场景 73ms，取统一包络 **75ms**。
推导：较慢引擎的每元素斜率 × N × 1.15（拟合余量）× 2（GC/抖动余量），并与实测 P95×1.2 取大；
`verify-bound.mjs` 两轮共 120 次独立采样零越界，实测余量 40% 以上。

### 大数组的取舍：全量 vs 结构复用

- `arrayMode: 'full'`（默认）：逐条全量，准但与 N 成正比。
- `arrayMode: 'structural'`：首元素全量校验并取**结构签名**（类型 + 对象键集合，递归、与取值规则无关）；
  中间元素只比签名，签名相同复用结果，**类型/结构不一致立即回退逐条**；
  末元素始终全量（尾部哨兵——攻击者放脏数据的位置不漏）。

结构模式在 R=40 宽表上提速 3–6 倍，且 R 越大收益越大（签名成本只与字段数有关）。
**代价如实记录**：中间元素同构但取值违规（如同是 string 却不符合 len）会被复用跳过，
基准输出 `midValueViolationMissed: true`。安全敏感链路保持默认 full，结构模式只用于可信上游的批量接口。

## 三、兼容：严格模式灰度

`strict: true` 时多余字段报错；老客户端确实会多传，所以严格模式按客户端版本灰度：

```js
grayRatio(errorRate, versionCoverage) // = errorRate / versionCoverage，裁剪到 [0,1]
```

例：错误率 1%、版本覆盖率 25% → 灰度比例 **4%**；错误率 50%、覆盖率 25% → 裁剪为 100%。
`versionCoverage` 为 0 抛 `RangeError`。

## 文档生成

同一份 schema 直接出 Markdown，数组元素路径用 `*`：

```js
toMarkdown(schema); // 含 orders.*.items.*.sku 这样的路径行
```

## 旧 API 兼容

旧的扁平写法 `{ 字段: [rules.required, rules.len(3)] }` 仍可直接传入，
走独立 legacy 运行器，逐字保留旧语义与旧返回结构（`errors[字段]`、`__unknown`），新代码请用节点式 schema。
