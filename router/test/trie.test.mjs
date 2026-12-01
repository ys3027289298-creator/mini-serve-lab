
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RouteTree,
  HotRouter,
  buildRouteTree,
  parsePattern,
  splitPathname,
  reload,
} from '../src/trie.mjs';

// 构造一组覆盖静态/参数/通配混排的路由表（确定性，无随机）
const MIXED_ROUTES = [
  '/users/list',
  '/users/create',
  '/users/me',
  '/users/:id',
  '/users/:id/posts',
  '/users/:id/posts/:postId',
  '/posts/:id',
  '/api/v1/users/:id',
  '/files/*',
  '/files/photos/*',
  '/files/photos/:year/*',
  '/proxy/:bucket/*',
  '/a/b',
  '/a/:x',
  '/a/*',
  '/u/:name',
  '/x/:p1/y/:p2',
];

test('trie: 静态路径命中且无参数', () => {
  const t = buildRouteTree(MIXED_ROUTES);
  const r = t.match('/users/list');
  assert.equal(r.path, '/users/list');
  assert.deepEqual(r.params, {});
});

test('trie: 静态不命中返回 null（表中无参数兜底时）', () => {
  const t = buildRouteTree(['/users/list']);
  assert.equal(t.match('/users/find'), null);
});

test('trie: 静态段未命中但同级有参数槽时，回退参数匹配', () => {
  const t = buildRouteTree(MIXED_ROUTES);
  const r = t.match('/users/find');
  assert.equal(r.path, '/users/:id');
  assert.equal(r.params.id, 'find');
});

test('trie: 参数段解析与解码', () => {
  const t = buildRouteTree(MIXED_ROUTES);
  assert.equal(t.match('/users/42').params.id, '42');
  assert.equal(t.match('/u/a%20b').params.name, 'a b');
  const r = t.match('/x/1/y/2');
  assert.deepEqual(r.params, { p1: '1', p2: '2' });
});

test('trie: 段数不足/过多不命中（无通配分支）', () => {
  const t = buildRouteTree(['/a/b/c']);
  assert.equal(t.match('/a/b'), null);
  assert.equal(t.match('/a/b/c/d'), null);
});

test('trie: 通配吞掉剩余段并保留 rest', () => {
  const t = buildRouteTree(MIXED_ROUTES);
  const r = t.match('/files/a/b/c');
  assert.equal(r.path, '/files/*');
  assert.deepEqual(r.rest, ['a', 'b', 'c']);
});

test('trie: 通配可匹配空剩余（/files/* 匹配 /files）', () => {
  const t = buildRouteTree(['/files/*']);
  const r = t.match('/files');
  assert.equal(r.path, '/files/*');
  assert.deepEqual(r.rest, []);
});

test('trie: /users/list 优先于 /users/:id —— 参数先插入也不抢匹配', () => {
  // 顺序 A：参数先建
  const a = new RouteTree().addRoute('/users/:id').addRoute('/users/list').finalize();
  assert.equal(a.match('/users/list').path, '/users/list');
  assert.equal(a.match('/users/42').path, '/users/:id');
  assert.equal(a.match('/users/42').params.id, '42');
  // 顺序 B：静态先建
  const b = new RouteTree().addRoute('/users/list').addRoute('/users/:id').finalize();
  assert.equal(b.match('/users/list').path, '/users/list');
  assert.equal(b.match('/users/42').path, '/users/:id');
});

test('trie: 静态子树失败时回退参数节点（关键回退场景）', () => {
  const t = buildRouteTree(['/users/list', '/users/:id/posts']);
  // /users/list 是终结静态节点，但路径还多一段：静态分支走不通 -> 回退到 :id
  const r = t.match('/users/list/posts');
  assert.equal(r.path, '/users/:id/posts');
  assert.equal(r.params.id, 'list');
  // 精确静态仍然优先
  assert.equal(t.match('/users/list').path, '/users/list');
  // 普通参数路径正常
  const r2 = t.match('/users/42/posts');
  assert.equal(r2.path, '/users/:id/posts');
  assert.equal(r2.params.id, '42');
});

test('trie: 三级优先级 static > param > wild', () => {
  const t = buildRouteTree(['/a/b', '/a/:x', '/a/*']);
  assert.equal(t.match('/a/b').path, '/a/b'); // 静态精确
  assert.equal(t.match('/a/zzz').path, '/a/:x'); // 参数优先于通配
  const r = t.match('/a/zzz/extra'); // 参数路由段数不够 -> 回退 -> 通配
  assert.equal(r.path, '/a/*');
  assert.deepEqual(r.rest, ['zzz', 'extra']);
  // 静态前缀多段失败后同样回退到通配
  const r2 = t.match('/a/b/extra');
  assert.equal(r2.path, '/a/*');
  assert.deepEqual(r2.rest, ['b', 'extra']);
});

test('trie: 同一参数槽被不同参数名共用时，按命中路由取名', () => {
  const t = buildRouteTree(['/a/:id', '/a/:userId/b']);
  assert.equal(t.match('/a/42').path, '/a/:id');
  assert.equal(t.match('/a/42').params.id, '42');
  const r = t.match('/a/7/b');
  assert.equal(r.path, '/a/:userId/b');
  assert.equal(r.params.userId, '7');
});

test('trie: 带参数前缀的通配 /files/photos/:year/*', () => {
  const t = buildRouteTree(MIXED_ROUTES);
  const r = t.match('/files/photos/2024/jan/a.png');
  assert.equal(r.path, '/files/photos/:year/*');
  assert.equal(r.params.year, '2024');
  assert.deepEqual(r.rest, ['jan', 'a.png']);
  // 更深的静态通配前缀优先于浅通配
  const r2 = t.match('/files/photos/2024');
  assert.equal(r2.path, '/files/photos/:year/*');
  assert.deepEqual(r2.rest, []);
});

test('trie: 确定性——同表构建两次 canonical 树形逐字节相同', () => {
  const t1 = buildRouteTree(MIXED_ROUTES);
  const t2 = buildRouteTree(MIXED_ROUTES.slice());
  assert.ok(t1.canonicalJSON().length > 0);
  assert.equal(t1.canonicalJSON(), t2.canonicalJSON());
  assert.ok(t1.structureEqual(t2));
});

test('trie: 确定性——乱序插入得到同一棵树（结构与规范化序列化）', () => {
  const forward = new RouteTree();
  for (const p of MIXED_ROUTES) forward.addRoute(p);
  forward.finalize();
  const reversed = new RouteTree();
  for (const p of [...MIXED_ROUTES].reverse()) reversed.addRoute(p);
  reversed.finalize();
  assert.equal(forward.canonicalJSON(), reversed.canonicalJSON());
  // 两次构建对同一批查询的结果完全一致
  const queries = ['/users/list', '/users/9/posts/3', '/files/x/y', '/a/b', '/a/q', '/nope'];
  for (const q of queries) {
    assert.deepEqual(forward.match(q), reversed.match(q), `query ${q}`);
  }
});

test('trie: finalize 后禁止继续插入（已发布树不可变）', () => {
  const t = buildRouteTree(['/a']);
  assert.throws(() => t.addRoute('/b'), /finalized/);
});

test('trie: 非法模式报错（通配不在末尾 / 参数名为空）', () => {
  assert.throws(() => parsePattern('/a/*/b'), /last segment/);
  assert.throws(() => parsePattern('/a/:'), /empty parameter/);
  assert.throws(() => buildRouteTree(['']), /non-empty/);
});

test('trie: 回退阶梯——paramFallbacks 计数与 O(L*(B+1)) 代价不等式', () => {
  // 构造 5 级“静态陷阱 -> 回退参数链”阶梯：
  // W 是全参数赢家；T_k 在共享参数链的第 k 个节点上挂静态 'x' 陷阱，
  // 查询是 6 个 'x'：每级先试静态陷阱（在末端失败），再回退参数槽继续。
  const W = '/:p0/:p1/:p2/:p3/:p4/:p5';
  const ladder = [W];
  for (let k = 1; k <= 5; k++) {
    const leading = Array.from({ length: k }, (_, i) => `:p${i}`).join('/');
    ladder.push(`/${leading}/x/zzz-trap`);
  }
  const t = buildRouteTree(ladder);
  const q = '/x/x/x/x/x/x';
  const L = splitPathname(q).length;
  const { match: hit, stats } = t.matchDetailed(q);
  assert.equal(hit.path, W, '应沿参数链命中全参数赢家');
  assert.deepEqual(hit.params, { p0: 'x', p1: 'x', p2: 'x', p3: 'x', p4: 'x', p5: 'x' });
  assert.equal(stats.paramFallbacks, 5, '每级一次静态失败后回退参数');
  assert.equal(stats.fallbacks, 5);
  // 精确计数恒等式：走过的边 = 失败边(=fallbacks) + 成功路径边(<=L)
  assert.equal(stats.edgeVisits, stats.fallbacks + L);
  // 任务给出的代价模型：工作量正比于 L*(回退次数+1)
  assert.ok(stats.edgeVisits <= L * (stats.fallbacks + 1));
  // 回退次数上界由参数段个数定出：本表 Pmax=6，paramFallbacks=5 <= Pmax
  const Pmax = Math.max(...ladder.map((p) => parsePattern(p).paramCount));
  assert.equal(Pmax, 6);
  assert.ok(stats.paramFallbacks <= Pmax);
});

test('trie: 随机小表不变量——代价不等式与 miss 计数恒等式', () => {
  // 确定性 PRNG
  let seed = 0xC0FFEE;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const words = ['a', 'b', 'x'];
  const makePattern = () => {
    const segs = [];
    const n = 1 + Math.floor(rnd() * 4);
    for (let i = 0; i < n; i++) {
      const r = rnd();
      if (r < 0.55) segs.push(words[Math.floor(rnd() * words.length)]);
      else if (r < 0.85) segs.push(`:p${i}`);
      else {
        segs.push('*');
        break;
      }
    }
    return '/' + segs.join('/');
  };
  for (let caseIdx = 0; caseIdx < 120; caseIdx++) {
    const routes = new Set();
    const nRoutes = 1 + Math.floor(rnd() * 12);
    while (routes.size < nRoutes) routes.add(makePattern());
    const t = buildRouteTree([...routes]);
    for (let qIdx = 0; qIdx < 24; qIdx++) {
      const L = 1 + Math.floor(rnd() * 6);
      const qsegs = Array.from({ length: L }, () => {
        const r = rnd();
        return r < 0.7 ? words[Math.floor(rnd() * words.length)] : `v${Math.floor(rnd() * 9)}`;
      });
      const q = '/' + qsegs.join('/');
      const { match, stats } = t.matchDetailed(q);
      const qLen = splitPathname(q).length;
      assert.ok(
        stats.edgeVisits <= qLen * (stats.fallbacks + 1),
        `case ${caseIdx} q=${q} ev=${stats.edgeVisits} f=${stats.fallbacks} L=${qLen}`,
      );
      if (!match) {
        assert.equal(stats.edgeVisits, stats.fallbacks, `miss 时每条探索边都对应一次回退: ${q}`);
        assert.equal(stats.wildHits, 0);
      }
    }
  }
});

test('hot: publish 是整表指针交换，旧快照在交换后仍完整可用', () => {
  const v1 = buildRouteTree(
    [{ path: '/users/:id', meta: { v: 1 } }],
    { tag: 1 },
  );
  const v2 = buildRouteTree(
    [
      { path: '/users/:id', meta: { v: 2 } },
      { path: '/users/list', meta: { v: 2 } },
    ],
    { tag: 2 },
  );
  const router = new HotRouter(v1);
  const oldSnapshot = router.snapshot(); // 在途请求持有的快照
  assert.equal(router.version, 0);
  router.publish(v2); // 一次指针交换
  assert.equal(router.version, 1);
  // 新请求看到新表
  const rNew = router.match('/users/list');
  assert.equal(rNew.path, '/users/list'); // v2 新增的静态路由，静态优先命中
  assert.equal(rNew.meta.v, 2);
  // 旧快照仍是完整旧表：v1 没有 /users/list 静态路由，该路径只能按 /users/:id 匹配
  const rOldList = oldSnapshot.match('/users/list');
  assert.equal(rOldList.path, '/users/:id');
  assert.equal(rOldList.meta.v, 1);
  const rOld = oldSnapshot.match('/users/42');
  assert.equal(rOld.path, '/users/:id');
  assert.equal(rOld.meta.v, 1);
  // 当前快照就是 v2
  assert.equal(router.snapshot().tag, 2);
  // 拒绝发布未 finalize 的树 / 空值
  const dirty = new RouteTree().addRoute('/x');
  assert.throws(() => router.publish(dirty), /finalized/);
  assert.throws(() => router.publish(null), /finalized/);
});

test('hot: 高频交换 + 并发查询下快照版本始终一致（无半新半旧）', async () => {
  const routesV1 = [
    { path: '/users/:id', meta: { v: 1 } },
    { path: '/posts/:id', meta: { v: 1 } },
    { path: '/files/*', meta: { v: 1 } },
  ];
  const routesV2 = [
    ...routesV1.map((r) => ({ ...r, meta: { v: 2 } })),
    { path: '/users/list', meta: { v: 2 } },
  ];
  const v1 = buildRouteTree(routesV1, { tag: 1 });
  const v2 = buildRouteTree(routesV2, { tag: 2 });
  const router = new HotRouter(v1);
  const queries = ['/users/1', '/users/2', '/posts/9', '/files/a/b/c', '/users/list'];
  let mismatches = 0;
  let checked = 0;

  const swapper = (async () => {
    for (let i = 0; i < 150; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      router.publish(i % 2 === 0 ? v2 : v1);
    }
  })();

  for (let round = 0; round < 400; round++) {
    for (const q of queries) {
      const snap = router.snapshot(); // 每个请求只取一次快照
      const r = snap.match(q);
      if (r && r.meta) {
        checked++;
        if (r.meta.v !== snap.tag) mismatches++;
      }
    }
    if (round % 25 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  await swapper;
  assert.equal(mismatches, 0, `发现 ${mismatches} 次快照版本不一致`);
  assert.ok(checked > 0);
});

test('hot: reload 构建新树并发布，返回旧树', () => {
  const router = new HotRouter(buildRouteTree(['/a']));
  const old = router.current();
  const prev = reload(router, ['/a', '/b']);
  assert.equal(prev, old);
  assert.equal(router.match('/b').path, '/b');
  assert.equal(router.version, 1);
});
