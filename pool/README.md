# pool

`node --test` 跑自检。

## 两个数怎么定

- **池大小**：`poolSize({ dbMax, instances, opsReserve })` = `floor((dbMax - opsReserve) / instances)`。总数由数据库连接上限定，按实例均分并预留运维连接；各实例独立拍会合计超限。每实例不足一个连接时直接报错，不静默兜底（兜底会重新突破上限）。
- **租期**：`leaseMs(txDurations, { p = 0.99, headroom = 1.2 })` = 事务级耗时（借出到归还的总时长）的 p99 × 1.2。按事务级而不是语句级算，否则长事务（一个事务十几条语句）必然被误杀。短租期回收快但误杀正常慢事务，长租期假性耗尽拖得久，p99 + 20% 余量是折中。

## 租期强制回收

`createPool({ leaseMs, onReclaim })` 后，占用从 `acquire` 起算，超期由 `reap()` 强制回收：连接状态未知直接丢弃（不回空闲池）、`reclaimed` 计数加一并触发 `onReclaim` 告警；有排队者则新建连接补上。被回收连接的迟到 `release` 返回 `not_busy`。

所有时间判断只走注入的 `now`，同样的事件序列重放两次，`reclaimed` 计数一致。
