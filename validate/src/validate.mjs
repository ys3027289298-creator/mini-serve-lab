
// 请求体校验：必填、类型、范围、未知字段
export const rules = {
  required: (v) => (v === undefined || v === null || v === '') ? '必填' : null,
  int: (v) => (!Number.isInteger(v) ? '必须是整数' : null),
  min: (n) => (v) => (typeof v === 'number' && v < n ? `不能小于 ${n}` : null),
  max: (n) => (v) => (typeof v === 'number' && v > n ? `不能大于 ${n}` : null),
  len: (n) => (v) => (typeof v === 'string' && v.length !== n ? `长度必须是 ${n}` : null),
};

export function validate(schema, input, { strict = false } = {}) {
  const errors = {};
  const out = {};
  for (const [key, checks] of Object.entries(schema)) {
    const v = input?.[key];
    for (const fn of checks) {
      const msg = fn(v);
      if (msg) { (errors[key] ||= []).push(msg); }
    }
    if (errors[key] === undefined) out[key] = v;
  }
  if (strict) {
    const allowed = new Set(Object.keys(schema));
    for (const k of Object.keys(input || {})) {
      if (!allowed.has(k)) (errors.__unknown ||= []).push(k);
    }
  }
  return { ok: Object.keys(errors).length === 0, errors, value: out };
}
