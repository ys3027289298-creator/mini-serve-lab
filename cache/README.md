# cache

`node --test` 跑自检。

缓存层按 TTL 判断新鲜度，但回源拿到 304 时必须刷新自己的时间戳与标记，
否则会出现「过期但内容没变 -> 回源 -> 304 -> 时间戳不更新 -> 下次又回源」的循环。

- `getWithRevalidation(key, { load, revalidate })`：过期时回源，304 复用旧 body 并刷新时间戳；
  200 更新 body 与 etag。
- `markNotModified(key, etag)`：给按 HTTP 语义回源的反向缓存/网关用，处理 304 时显式刷新条目。
