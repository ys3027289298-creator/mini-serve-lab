
// 两个引擎共享的部件：类型判定、结构签名、数组校验策略、错误排序
// 错误路径格式：字段名与数组下标都作为段，用点连接，如 orders.2.items.0.sku

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

const TYPE_CHECKS = {
  object: isPlainObject,
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number',
  boolean: (v) => typeof v === 'boolean',
};

export function typeOk(type, v) {
  if (!type || type === 'any') return true;
  const fn = TYPE_CHECKS[type];
  return fn ? fn(v) : true;
}

// 结构签名：只描述类型与对象键集合（递归嵌套），不跑任何取值规则。
// 大数组结构复用时，签名相同即视为同构，成本远低于逐条全量规则。
export function signature(node, v) {
  if (v === null || typeof v !== 'object') return `_${typeName(v)}`;
  if (Array.isArray(v)) {
    const itemNode = node && node.items;
    return `[${v.map((x) => signature(itemNode, x)).join(',')}]`;
  }
  const fields = (node && node.fields) || {};
  const parts = Object.keys(v)
    .sort()
    .map((k) => `${k}:${signature(fields[k], v[k])}`);
  return `{${parts.join(',')}}`;
}

// 数组策略：
// - full（默认，安全）：逐条全量校验，尾部脏数据必中
// - structural（快速，opt-in）：首元素全量；中间元素只比结构签名，
//   不一致才回退逐条；末元素始终全量（尾部哨兵，保证确定性、防尾部攻击）
export function validateElements(node, arr, basePath, walkOne, ctx) {
  const mode = ctx.arrayMode || 'full';
  if (mode !== 'structural' || arr.length <= 2 || !node.items) {
    for (let i = 0; i < arr.length; i++) {
      walkOne(node.items, arr[i], basePath.concat(i), ctx);
    }
    return;
  }
  walkOne(node.items, arr[0], basePath.concat(0), ctx);
  const baseSig = signature(node.items, arr[0]);
  const last = arr.length - 1;
  for (let i = 1; i < last; i++) {
    if (signature(node.items, arr[i]) !== baseSig) {
      walkOne(node.items, arr[i], basePath.concat(i), ctx); // 类型/结构不一致 -> 回退逐条
    }
  }
  walkOne(node.items, arr[last], basePath.concat(last), ctx);
}

// 同段按下标数值比较，其余按字符串比较；同路径保留产生顺序（规则声明序）
export function compareSegments(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    const xi = Number(x);
    const yi = Number(y);
    if (Number.isInteger(xi) && Number.isInteger(yi) && `${xi}` === x && `${yi}` === y) {
      return xi - yi;
    }
    return x < y ? -1 : 1;
  }
  return 0;
}

export function sortErrors(errors) {
  return errors
    .map((e, i) => ({ ...e, seq: i }))
    .sort((a, b) => compareSegments(a.segments, b.segments) || a.seq - b.seq)
    .map(({ segments, rule, message }) => ({ path: segments.join('.'), rule, message }));
}
