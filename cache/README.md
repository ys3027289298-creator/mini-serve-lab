# cache

TTL 缓存（穿透保护、写后失效、版本号防脏读）。空结果默认不缓存，可用 `cacheEmpty` + `emptyTtlMs` 改为短 TTL 缓存，防止一次逻辑空结果被放大成持续错误。
背景见 `../docs/autocomplete-incident.md`。

`node --test` 跑自检。
