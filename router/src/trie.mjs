
// 段式前缀树路由（trie）
//
// 树结构里直接体现优先级：每个节点同时持有
//   staticChildren: Map<精确段, 子节点>  —— 静态段独立子节点，O(1) 精确查找
//   paramChild:      唯一参数槽          —— :name，吃掉任意非空段
//   wildChild:       唯一通配槽          —— *，吞掉从当前段开始的所有剩余段
// 查找顺序固定为 静态 -> 参数 -> 通配：先沿静态子树走到底；静态分支失败再回退到
// 参数槽；参数分支也失败才落到通配。这样 /users/list 与 /users/:id 共存时，
// /users/list 一定命中静态路由，不会被参数段抢走。
//
// 复杂度：设路径段数为 L，一次查找中发生 B 次回退，则段级工作量上界为 O(L*(B+1))；
// 回退只能沿参数槽发生，B 由路径/路由上的参数段个数 P 给出（B <= P，见 matchDetailed
// 的计数与 bench 的 boundCheck）。通配分支一旦到达即吞掉剩余段并终结，不会继续深挖。
// 任意表格的通用天花板是遍历到的 trie 节点数 O(N*L)（N 为路由数），通配/参数高度
// 重叠的极端表会逼近这个上界（见 router/bench/bench.mjs 的 wildcardHeavy 用例）。
//
// 热更新：新表在树外完整构建并 finalize，发布时只做一次根指针赋值
// （HotRouter.publish）。JS 同步执行区间内赋值不可打断，故交换原子；每个请求在
// 入口 snapshot() 取一份根引用，遍历期间即使发布新表，它持有的仍是完整旧快照，
// 不会出现半新半旧。旧树由在途快照继续引用，请求结束后自然回收。

export const SEG_KIND = { STATIC: 'static', PARAM: 'param', WILD: 'wild' };

// 拆分路径为段：忽略空段（连续 '/'、首尾 '/' 等价）。调用方应先剥掉 query/hash。
export function splitPathname(pathname) {
  return String(pathname).split('/').filter((s) => s.length > 0);
}

// 解析路由模式为段描述；'*' 只允许出现在最后一段（语义为吞掉剩余段）。
export function parsePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new TypeError('route pattern must be a non-empty string');
  }
  const raw = pattern.split('/').filter((s) => s.length > 0);
  if (raw.length === 0) throw new TypeError(`empty route pattern: ${pattern}`);
  const segs = raw.map((p, i) => {
    if (p === '*') {
      if (i !== raw.length - 1) {
        throw new Error(`wildcard '*' must be the last segment: ${pattern}`);
      }
      return { kind: SEG_KIND.WILD };
    }
    if (p.startsWith(':')) {
      const name = p.slice(1);
      if (!name) throw new Error(`empty parameter name in pattern: ${pattern}`);
      return { kind: SEG_KIND.PARAM, name };
    }
    return { kind: SEG_KIND.STATIC, value: p };
  });
  return {
    pattern,
    segs,
    length: segs.length,
    paramNames: segs.filter((s) => s.kind === SEG_KIND.PARAM).map((s) => s.name),
    paramCount: segs.filter((s) => s.kind === SEG_KIND.PARAM).length,
    hasWild: segs.some((s) => s.kind === SEG_KIND.WILD),
  };
}

function decodeSegment(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    // 畸形百分号编码时保留原文，而不是让整个匹配抛错
    return s;
  }
}

function normalizeRoute(input) {
  if (typeof input === 'string') return { path: input, handler: null, name: null, meta: null };
  if (!input || typeof input.path !== 'string') {
    throw new TypeError('route must be a string or { path, handler?, name?, meta? }');
  }
  return {
    path: input.path,
    handler: input.handler ?? null,
    name: input.name ?? null,
    meta: input.meta ?? null,
  };
}

function routePathOf(r) {
  return typeof r === 'string' ? r : r.path;
}

class TrieNode {
  constructor() {
    this.staticChildren = new Map(); // 精确静态段 -> TrieNode
    this.paramChild = null; // 本级唯一参数槽 -> TrieNode
    this.wildChild = null; // 本级唯一通配槽 -> TrieNode（终结节点）
    this.route = null; // 若该节点本身是某条路由的终点，挂路由描述
  }
}

function makeResult(route, values, rest) {
  const params = {};
  for (let i = 0; i < route.parsed.segs.length; i++) {
    const seg = route.parsed.segs[i];
    if (seg.kind === SEG_KIND.PARAM) {
      // values[i] 是沿路径在第 i 段参数槽捕获的原始段值；
      // 参数名以命中路由自身的模式为准（同一参数槽可被 :id / :userId 共用）。
      params[seg.name] = decodeSegment(values[i]);
    }
  }
  return {
    path: route.path,
    name: route.name,
    handler: route.handler,
    meta: route.meta,
    params,
    rest,
  };
}

// 有序 DFS + 回退。stats 为 null 时走纯热路径（不计数）。
function walk(node, depth, segs, values, stats) {
  if (stats) {
    if (depth > stats.maxDepth) stats.maxDepth = depth;
  }

  // 路径段已耗尽：当前节点上的终结路由优先级最高；
  // 否则通配槽可以匹配空剩余（/files/* 匹配 /files，与旧实现语义一致）。
  if (depth === segs.length) {
    if (node.route) return makeResult(node.route, values, []);
    if (node.wildChild && node.wildChild.route) {
      if (stats) stats.wildHits++;
      return makeResult(node.wildChild.route, values, []);
    }
    return null;
  }

  const seg = segs[depth];

  // 1) 静态优先：精确键一次 Map 查找，命中就先走完整静态子树
  let staticFailed = false;
  const staticChild = node.staticChildren.get(seg);
  if (staticChild) {
    if (stats) {
      stats.staticBranches++;
      stats.edgeVisits++;
    }
    const hit = walk(staticChild, depth + 1, segs, values, stats);
    if (hit) return hit;
    // 静态子树未能匹配整条路径 -> 回退
    if (stats) stats.fallbacks++;
    staticFailed = true;
  }

  // 2) 参数次之：本级唯一参数槽吃掉当前段，继续
  if (node.paramChild) {
    values[depth] = seg;
    if (stats) {
      stats.paramBranches++;
      stats.edgeVisits++;
      // 仅当本层先试了静态且失败，才算一次“回退到参数节点”
      if (staticFailed) stats.paramFallbacks++;
    }
    const hit = walk(node.paramChild, depth + 1, segs, values, stats);
    if (hit) return hit;
    if (stats) stats.fallbacks++;
  }

  // 3) 通配最低：吞掉当前段及之后全部段，直接终结
  if (node.wildChild && node.wildChild.route) {
    if (stats) {
      stats.wildHits++;
      stats.edgeVisits++;
    }
    return makeResult(node.wildChild.route, values, segs.slice(depth));
  }

  return null;
}

export class RouteTree {
  constructor() {
    this.root = new TrieNode();
    this.tag = null; // 版本标记（热更新压测/快照一致性校验用）
    this._finalized = false;
    this._routeCount = 0;
  }

  get finalized() {
    return this._finalized;
  }

  // 发布前调用：冻结构建态，之后 addRoute 直接抛错，保证已发布树不可变。
  finalize() {
    this._finalized = true;
    return this;
  }

  addRoute(input) {
    if (this._finalized) {
      throw new Error('RouteTree is finalized; build a new tree and publish it instead of mutating');
    }
    const route = normalizeRoute(input);
    route.parsed = parsePattern(route.path);
    let node = this.root;
    for (const seg of route.parsed.segs) {
      if (seg.kind === SEG_KIND.STATIC) {
        let next = node.staticChildren.get(seg.value);
        if (!next) {
          next = new TrieNode();
          node.staticChildren.set(seg.value, next); // 静态子节点独立、按键存放
        }
        node = next;
      } else if (seg.kind === SEG_KIND.PARAM) {
        if (!node.paramChild) node.paramChild = new TrieNode(); // 参数槽每级唯一
        node = node.paramChild;
      } else {
        if (!node.wildChild) node.wildChild = new TrieNode(); // 通配槽每级唯一
        node = node.wildChild;
      }
    }
    node.route = route; // 同模式重复注册以后者覆盖（构建器需自行去重）
    this._routeCount++;
    return this;
  }

  // 热路径：返回 { path, name, handler, meta, params, rest } 或 null
  match(pathname) {
    return walk(this.root, 0, splitPathname(pathname), [], null);
  }

  // 带计数的匹配：edgeVisits=实际走过的树边数（段消费次数），
  // fallbacks=候选分支失败后回退的次数；用于验证 O(L*(B+1)) 上界。
  matchDetailed(pathname) {
    const segs = splitPathname(pathname);
    const stats = {
      edgeVisits: 0,
      fallbacks: 0,
      paramFallbacks: 0,
      staticBranches: 0,
      paramBranches: 0,
      wildHits: 0,
      maxDepth: 0,
    };
    const matchResult = walk(this.root, 0, segs, [], stats);
    return { match: matchResult, stats };
  }

  // 规范化序列化：静态键排序后输出，与插入顺序无关。
  // 同一路由表构建两次，canonicalJSON 必然逐字节相同（确定性树形）。
  canonicalJSON() {
    return JSON.stringify(canonicalNode(this.root));
  }

  // 树结构 + 终点路由路径的深度相等比较
  structureEqual(other) {
    return other instanceof RouteTree && this.canonicalJSON() === other.canonicalJSON();
  }

  // 内存/结构画像：节点数即独立前缀数，静态边数反映“静态子节点独立”的内存开销。
  describe() {
    let nodes = 0;
    let staticEdges = 0;
    let paramEdges = 0;
    let wildEdges = 0;
    let maxDepth = 0;
    const stack = [{ node: this.root, depth: 0 }];
    while (stack.length) {
      const { node, depth } = stack.pop();
      nodes++;
      if (depth > maxDepth) maxDepth = depth;
      for (const child of node.staticChildren.values()) {
        staticEdges++;
        stack.push({ node: child, depth: depth + 1 });
      }
      if (node.paramChild) {
        paramEdges++;
        stack.push({ node: node.paramChild, depth: depth + 1 });
      }
      if (node.wildChild) {
        wildEdges++;
        stack.push({ node: node.wildChild, depth: depth + 1 });
      }
    }
    return {
      nodes,
      staticEdges,
      paramEdges,
      wildEdges,
      routes: this._routeCount,
      maxDepth,
    };
  }
}

function canonicalNode(node) {
  const statics = {};
  const entries = [...node.staticChildren.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  for (const [key, child] of entries) statics[key] = canonicalNode(child);
  return {
    s: statics,
    p: node.paramChild ? canonicalNode(node.paramChild) : null,
    w: node.wildChild ? canonicalNode(node.wildChild) : null,
    r: node.route ? node.route.path : null,
  };
}

// 一次性全量构建：先按路径确定性排序再插入，得到与输入顺序无关的规范树。
// finalize:false 用于“增量插入 + 定期重整”过程中产出仍可继续插入的重整树。
export function buildRouteTree(routes, { sort = true, tag = null, finalize = true } = {}) {
  const tree = new RouteTree();
  tree.tag = tag;
  const list = sort
    ? [...routes].sort((a, b) => {
        const pa = routePathOf(a);
        const pb = routePathOf(b);
        return pa < pb ? -1 : pa > pb ? 1 : 0;
      })
    : routes;
  for (const r of list) tree.addRoute(r);
  return finalize ? tree.finalize() : tree;
}

// 热更新路由器：持有当前完整树的引用，publish 做整表指针交换。
export class HotRouter {
  #root;
  #version = 0;

  constructor(tree = null) {
    this.#root = tree;
  }

  get version() {
    return this.#version;
  }

  // 请求入口调用一次：拿到本请求专属的完整快照，之后匹配只用该快照。
  snapshot() {
    return this.#root;
  }

  current() {
    return this.#root;
  }

  // 原子发布新树。要求新树已 finalize（构建期的原地修改对在途请求不可见）。
  // 返回旧树引用，调用方在确认无在途快照后可释放（JS GC 自动回收）。
  publish(tree) {
    if (!(tree instanceof RouteTree) || !tree.finalized) {
      throw new Error('HotRouter.publish requires a finalized RouteTree');
    }
    const previous = this.#root;
    this.#root = tree; // 单条引用赋值：同步代码内不可被打断 -> 交换原子
    this.#version += 1;
    return previous;
  }

  // 便捷入口：内部取一次快照再匹配（保证单次请求只看一份表）。
  match(pathname) {
    const tree = this.#root;
    return tree ? tree.match(pathname) : null;
  }

  matchDetailed(pathname) {
    const tree = this.#root;
    return tree ? tree.matchDetailed(pathname) : null;
  }
}

// 把新树构建 + 发布封装成一次热更新（构建在当前事件循环同步完成，
// 耗时见 bench 的 rebuildBlockingMs；生产中应把 buildRouteTree 放到 worker，
// 主线程只做 publish 指针交换）。
export function reload(hotRouter, routes, options = {}) {
  const next = buildRouteTree(routes, options);
  return hotRouter.publish(next);
}
