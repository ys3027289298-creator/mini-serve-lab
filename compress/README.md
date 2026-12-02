# compress

`node --test` 跑自检。

## 设计要点

1. **按内容类型跳过，不按扩展名**：`shouldCompressType` 只看响应头 `Content-Type`。
   图片/音视频/压缩包/pdf 等本身已是高熵编码，再压一次只多头部和字典，体积不降反升
   （`image/svg+xml` 是文本，照常可压）。无类型信息时不武断跳过，交给实测比值兜底。
2. **实测压缩比兜底**：`compressResponse` 压完比较 `压缩后/原始`，比值 ≥ 1 就回退为
   identity。JSON 里嵌 base64 图片这类「类型可压、内容已无冗余」的响应由这一层拦住。
3. **长度头两条路不混用**：`lengthHeadersFor(mode, bytes)`——`length` 模式压完重算
   `Content-Length`；`chunked` 模式删掉长度头改 `Transfer-Encoding: chunked`。
   压了体却发原始长度会让客户端按长度读到一半判定结束。
4. **缓存键带内容协商维度**：`cacheKey` / `variantKey` 把协商出的编码并入键，
   配合 `Vary: Accept-Encoding`（`withVary` 幂等拼接），避免不支持压缩的客户端
   命中压过的缓存条目。
5. **级别按重复度选**：`redundancy` 用香农熵估算冗余，`pickLevel` 低重复度给低级别、
   高重复度才给高级别；不对所有响应统一拉满。
6. **确定性输出**：gzip 显式 `mtime: 0`，同一份响应压两次字节完全一致。
7. **压缩位置取舍**：`chooseCompressionPlacement` 按 CPU 占用与可定制程度两项打分，
   应用内可按业务定制但占自身 CPU，前置代理省 CPU 但看不到业务语义。
