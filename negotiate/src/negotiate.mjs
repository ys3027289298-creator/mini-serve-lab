
// 内容协商：解析 Accept、按质量值排序、通配回退
export function parseAccept(header) {
  return String(header ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [type, ...ps] = s.split(';').map((x) => x.trim());
    let q = 1;
    for (const p of ps) {
      const m = /^q=([\d.]+)$/.exec(p);
      if (m) q = Math.min(1, Math.max(0, parseFloat(m[1])));
    }
    return { type: type.toLowerCase(), q };
  }).sort((a, b) => b.q - a.q);
}

// 选择：完全匹配优先于类型通配，类型通配优先于全通配
export function choose(accept, offered) {
  const list = parseAccept(accept);
  if (!list.length) return { type: offered[0] ?? null, exact: true };
  const rank = (t) => {
    if (offered.includes(t)) return 3;
    const [maj] = t.split('/');
    if (offered.some((o) => o.split('/')[0] === maj && t.endsWith('/*'))) return 2;
    if (t === '*/*') return 1;
    return 0;
  };
  for (const { type, q } of list) {
    if (q === 0) continue;
    const r = rank(type);
    if (r > 0) {
      const hit = r === 3 ? type : offered.find((o) => r === 2 ? o.split('/')[0] === type.split('/')[0] : true);
      return { type: hit, exact: r === 3, q };
    }
  }
  return { type: null, exact: false };
}

// 编码：Accept-Encoding 同理，但要考虑「不声明就是可以接受任何编码」
export function chooseEncoding(header, offered) {
  const s = String(header ?? '').trim();
  if (!s) return offered[0] ?? 'identity';
  const list = parseAccept(s).filter((x) => x.q > 0);
  for (const { type } of list) if (offered.includes(type)) return type;
  return 'identity';
}

// 变体：同一个 URL 按协商结果返回不同内容时，缓存键和 ETag 都要带上变体
export function varyKey(base, chosen) {
  return `${base}|${chosen}`;
}
