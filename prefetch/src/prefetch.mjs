
// 预取提示：候选生成、去重、优先级、上限
export function candidates(history, n) {
  const seen = new Map();
  history.forEach((h, i) => seen.set(h, i));
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
}

// 去重：已经访问过的不再预取
export function filter(cands, visited) {
  return cands.filter((c) => !visited.includes(c));
}

// 优先级：距当前位置越近越优先，距离由并发预算定出
export function rank(cands, current) {
  return cands.map((c) => ({ ...c, score: 1 / (1 + Math.abs(c.at - current)) }))
    .sort((a, b) => b.score - a.score);
}

// 上限：并发预取的数量不能超过预算，超出的排队
export function limit(list, budget) {
  return { run: list.slice(0, budget), queue: list.slice(budget) };
}
