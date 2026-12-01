
// 路由匹配：静态段优先于参数段，支持 /users/:id 与通配
export function compile(pattern) {
  const parts = pattern.split('/').filter(Boolean);
  return parts.map((p) => {
    if (p.startsWith(':')) return { kind: 'param', name: p.slice(1) };
    if (p === '*') return { kind: 'wild' };
    return { kind: 'static', value: p };
  });
}

export function match(compiled, path) {
  const segs = path.split('/').filter(Boolean);
  const params = {};
  let i = 0;
  for (; i < compiled.length; i++) {
    const c = compiled[i];
    if (c.kind === 'wild') return { params, rest: segs.slice(i) };
    if (i >= segs.length) return null;
    if (c.kind === 'static') {
      if (segs[i] !== c.value) return null;
    } else {
      if (!segs[i]) return null;
      params[c.name] = decodeURIComponent(segs[i]);
    }
  }
  return i === segs.length ? { params, rest: [] } : null;
}

// 静态路由得分最高，参数次之，通配最低——用于同路径多路由的优先级
export function score(compiled) {
  let s = 0;
  for (const c of compiled) s += c.kind === 'static' ? 100 : c.kind === 'param' ? 10 : 1;
  return s;
}

// 段式前缀树实现（静态独立子节点 + 静态优先/失败回退 + 整表指针交换热更新），
// 详见 ./trie.mjs 与 ../BENCHMARK.md。上面的 compile/match/score 保留为线性基线。
export {
  SEG_KIND,
  splitPathname,
  parsePattern,
  RouteTree,
  HotRouter,
  buildRouteTree,
  reload,
} from './trie.mjs';
