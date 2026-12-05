# representation

`node --test` 跑自检。

同一个地址按请求头协商出内容类型后返回不同表示。三条不变量：

- 缓存键 = 地址 + 选中的内容类型；名单只有一种类型时可以省掉第二个维度（`cacheKeyParts`）
- JSON 与 XML 的字段都从同一个 data model 投影出来，渲染器不各自维护字段清单（`defineModel`/`project`）
- 默认内容类型只在应用侧定义一处，代理只透传 `Accept`（`createProxy`/`audit`）

`createApp(...).plan(url, headers)` 一次给出类型、缓存键和是否拒绝，同一串请求重放结果稳定。
