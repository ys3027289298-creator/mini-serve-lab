
// 规则套件：每条规则是 (value) => string|null，返回 null 表示通过。
// 工厂返回的函数带 ruleName，供错误对象与文档生成使用；直接传函数或调用工厂均可。
const tag = (name, fn) => {
  fn.ruleName = name;
  return fn;
};

export const required = () =>
  tag('required', (v) => (v === undefined || v === null || v === '' ? '必填' : null));

export const int = () =>
  tag('int', (v) => (!Number.isInteger(v) ? '必须是整数' : null));

export const min = (n) =>
  tag('min', (v) => (typeof v === 'number' && v < n ? `不能小于 ${n}` : null));

export const max = (n) =>
  tag('max', (v) => (typeof v === 'number' && v > n ? `不能大于 ${n}` : null));

export const len = (n) =>
  tag('len', (v) => (typeof v === 'string' && v.length !== n ? `长度必须是 ${n}` : null));

export const pattern = (re, msg = '格式不正确') =>
  tag('pattern', (v) => (typeof v === 'string' && !re.test(v) ? msg : null));

export const oneOf = (list) =>
  tag('oneOf', (v) => (!list.includes(v) ? `必须是 ${list.join('/')} 之一` : null));

// 兼容旧模块的聚合写法：rules.required 可直接当规则用，rules.len(3) 是工厂
export const rules = {
  required: required(),
  int: int(),
  min,
  max,
  len,
  pattern,
  oneOf,
};
