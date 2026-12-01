
// 特性开关：默认值、用户分桶、覆盖、缓存失效
export function createFlags({ defs = {}, bucketOf, now = () => Date.now() } = {}) {
  const overrides = new Map();
  let stamped = now();
  let cache = new Map();
  const bucket = bucketOf ?? ((id) => {
    let h = 0x811c9dc5;
    const s = String(id);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h % 10000;
  });
  return {
    // 判断某用户是否命中：覆盖 > 灰度 > 默认
    isOn(name, user) {
      const key = `${name}|${user ?? '-'}`;
      if (cache.has(key)) return cache.get(key);
      const d = defs[name];
      if (!d) { cache.set(key, false); return false; }
      let v;
      if (overrides.has(name)) v = overrides.get(name);
      else if (user != null && typeof d.percent === 'number') {
        v = bucket(user) < (d.percent / 100) * 10000;
      } else v = !!d.default;
      cache.set(key, v);
      return v;
    },
    setOverride(name, value) {
      overrides.set(name, value);
      cache.clear();
      stamped = now();
      return true;
    },
    clearOverride(name) {
      const ok = overrides.delete(name);
      cache.clear();
      return ok;
    },
    // 配置变更后要能让别人的缓存失效
    invalidate() { cache.clear(); stamped = now(); },
    get stamp() { return stamped; },
    defs() { return Object.keys(defs); },
  };
}
