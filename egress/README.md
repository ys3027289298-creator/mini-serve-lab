# egress

服务端统一出口：一条管线把事故里的四件事一次性做对。

```
Accept 协商 → 序列化 → Content-Type 跟随实际方式 → 字符集统一 utf-8
           → gzip 压缩并改写 Content-Length（或 chunked）→ 出口断言
```

核心入口 `buildResponse({...})`，配套 `negotiateAccept` /
`assertContentTypeConsistent` / `verifyEgress` / `assertEgress` / `decodeResponse`。

约定（与事故结论一致）：

- JSON 序列化 → `application/json; charset=utf-8`；纯文本分支 → `text/plain; charset=utf-8`，
  声明类型永远等于实际序列化方式， mismatch 由出口断言直接报错。
- `Accept` 匹配不到可产出类型时返回 `415` + `Allow: application/json, text/plain` + `Vary: Accept`，
  不悄悄回退 200。
- 压缩阈值 1024 字节；gzip 后 `Content-Length` 写压缩产物的真实长度；
  `chunked: true` 时不声明长度、走分块帧。
- 接收端用 `decodeResponse(res)` 完成去分帧 + 解压 + 取原始字节。

历史 GBK 数据的转码在 `../charset` 模块；协商/压缩/分块复用 `../negotiate`、
`../compress`、`../chunked`、`../vary`、`../contenttype`。

`node --test` 跑自检。
