# link

分页链接拼装、游标 URL、页码夹取，以及**公开链接会话参数净化**（事故修复）。

`node --test` 跑自检（`link.test.mjs` 11 例 + `session-params.test.mjs` 10 例）。

## 分页链接（`src/link.mjs` 原有）

- `build(base, { page, perPage, total })`：offset 分页的 RFC 8288 `Link` 头与页数。
- `cursor(base, lastKey, { limit })`：游标分页 URL（`cursor=` 透传不透明令牌）。
- `clampPage(page, pages)`：越界页码夹回 `[1, pages]`。
- `needsTotal(strategy)`：`offset` 需要总数，`cursor` 不依赖总数判完成。

## 会话参数净化（事故修复）

首页/商品链接曾把渲染会话拼进 URL（`?sid=…`、`?JSESSIONID=…` 或路径矩阵段
`/products/123;jsessionid=…`），比价站把会话串当成路径的一部分，同一商品被
识别成多个链接。新增：

```js
import {
  isSessionParam,        // 会话参数名识别（名单 + 模式，大小写不敏感）
  stripPathSession,      // '/p/123;jsessionid=ABC' -> '/p/123'
  stripSessionParams,    // URL 串 -> { url, pathname, kept, removed:[{key,value}] }
  canonicalPublicUrl,    // 生成干净公开链接：base + 业务 params，会话参数一律过滤
} from './src/link.mjs';

stripSessionParams('/products/88;jsessionid=z9?sid=secret&cursor=cur1');
// { pathname:'/products/88', url:'/products/88?cursor=cur1', removed:[{key:'sid',...}] }

canonicalPublicUrl('https://shop.example/products', { limit: 20, cursor: 'tok', sid: 'leak' });
// 'https://shop.example/products?limit=20&cursor=tok'
```

注意 `cursor` 是分页协议参数，不在会话名单内，始终保留。
端到端用法见 `../feed/src/api.mjs` 与 `../feed/FEED-FIX-DESIGN.md` 第 3.6 节。
