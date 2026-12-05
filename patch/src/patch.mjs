
// 部分更新：字段合并、空值语义、数组策略、乐观锁
export function apply(target, patch, { arrayStrategy = 'replace' } = {}) {
  const out = { ...target };
  const changed = [];
  for (const [k, v] of Object.entries(patch ?? {})) {
    // 显式的 null 表示清空，undefined 表示没提到
    if (v === undefined) continue;
    if (v === null) { out[k] = null; changed.push(k); continue; }
    if (Array.isArray(v) && arrayStrategy === 'merge' && Array.isArray(out[k])) {
      out[k] = [...out[k], ...v];
      changed.push(k);
      continue;
    }
    out[k] = v;
    changed.push(k);
  }
  return { value: out, changed };
}

// 乐观锁：带版本号的更新要校验版本，否则并发会互相覆盖
export function guard(currentVersion, givenVersion) {
  if (givenVersion === undefined) return { ok: false, reason: 'need_version' };
  if (Number(givenVersion) !== Number(currentVersion)) {
    return { ok: false, reason: 'conflict', current: currentVersion };
  }
  return { ok: true, next: currentVersion + 1 };
}

// 不可变字段：id、创建时间这类不该被部分更新改掉
export function protect(patch, immutable = []) {
  const dropped = [];
  const out = { ...patch };
  for (const k of immutable) {
    if (k in out) { delete out[k]; dropped.push(k); }
  }
  return { patch: out, dropped };
}

// 空补丁：没有任何字段要改时不该产生写操作
export function isEmpty(patch) {
  return !patch || Object.keys(patch).length === 0;
}
