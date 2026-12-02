// 校验标记的量化：碰撞概率、强/弱校验的命中率与正确性
//
// 摘要强度不是越高越好，而是按「不同表示数量」和「目标碰撞概率」定：
// 生日界近似为 n(n-1)/2^(bits+1)。

export function collisionProbability(bits, distinctRepresentations) {
  const n = Number(distinctRepresentations);
  if (!Number.isInteger(bits) || bits <= 0) throw new RangeError('bits 必须是正整数');
  if (!(n >= 0)) throw new RangeError('distinctRepresentations 必须 >= 0');
  if (n < 2) return 0;
  // 线性近似 n(n-1)/2^(bits+1) 只在值远小于 1 时成立；
  // 完整形式 1 - exp(-n(n-1)/2^(bits+1)) 避免短摘要下算出大于 1 的概率
  const lambda = (n * (n - 1)) / 2 ** (bits + 1);
  return -Math.expm1(-lambda);
}

// 场景分类：
// - same      前后字节一致 -> 任何标记都该命中
// - cosmetic  字节不同但展示一致（空白/格式） -> 强标记判为已修改多回源一次，
//             但没有正确性损失；弱标记可以命中
// - visible   字节不同且展示不同
//   - visibleCollapsing 为 true 的 visible 场景，弱规范化后会被误判为相同，
//     这就是「弱校验宽松、可能返回过期细节」的来源
export function compareValidators(scenarios) {
  const total = scenarios.length;
  if (!total) throw new RangeError('scenarios 不能为空');
  const summary = {
    strong: { matches: 0, requests: 0, hitRate: 0, staleServed: 0, correctness: 0 },
    weak: { matches: 0, requests: 0, hitRate: 0, staleServed: 0, correctness: 0 },
  };
  for (const s of scenarios) {
    const presentationSame = s.kind === 'same' || s.kind === 'cosmetic';
    // 两种标记的比较规则：
    // 强：字节必须完全一致
    // 弱：展示内容语义一致即可命中，于是 visible + visibleCollapsing 会误命中
    const strongMatch = s.kind === 'same';
    const weakMatch = presentationSame || (s.kind === 'visible' && s.visibleCollapsing === true);
    for (const [name, match] of [['strong', strongMatch], ['weak', weakMatch]]) {
      const m = summary[name];
      if (match) m.matches++;
      else m.requests++;
      if (match && !presentationSame) m.staleServed++;
    }
  }
  for (const m of Object.values(summary)) {
    m.hitRate = m.matches / total;
    m.correctness = 1 - m.staleServed / total;
  }
  return summary;
}

// 排序规则：正确性优先（返回过期内容就是用户看到的旧页面），
// 正确性相同再看命中率（少一次回源）。
export function chooseValidator(summary) {
  const candidates = [
    { name: 'strong', ...summary.strong },
    { name: 'weak', ...summary.weak },
  ];
  // 先比正确性，再比命中率；完全打平则取强校验（语义更明确）
  candidates.sort((a, b) => b.correctness - a.correctness || b.hitRate - a.hitRate);
  return candidates[0].name;
}
