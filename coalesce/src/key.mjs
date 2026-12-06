// 查询键：按查询的抽象语法树（AST）自动生成。
//
// 事故根因：合并键只由调用方手工挑出的几个参数拼成，租户这一最高区分维度
// 被漏在构造函数之外，两个租户的相同查询被当成同一个键合并，后到者拿到
// 前一个租户的订单。
//
// 修复原则（题面式子）：
//     Key(query) 的字段集合 必须等于 查询条件里所有区分性字段的集合
// 区分性字段不靠人工列举——查询先解析成 AST，键由整棵 AST 规范序列化得到，
// 字段集合由 collectDiscriminants(AST) 遍历算出。AST 上的每个条件节点都
// 参与键，新增任何查询维度都不可能被「忘记」。
//
// 合并层（coalesce.mjs）与缓存层（../../cache/src/cache.mjs）共用本文件的
// buildQueryKey，禁止各写一遍键构造。

// 单元分隔符：API 名与 AST 体之间、版本段之间使用，不会出现在正常查询参数里
export const KEY_SEP = '\u001f';

// 租户维度的候选字段名（命中即视为隔离维度；也可由调用方显式传入 tenant）
export const DEFAULT_TENANT_FIELDS = [
  'tenantId', 'tenant_id', 'tenantID', 'tenant',
  'orgId', 'org_id', 'organizationId', 'organization_id',
];

// ---------- AST 节点构造 ----------
// 文法（普通对象 + kind 标签，便于序列化与遍历）：
//   query { kind:'query', where: Expr }
//   and   { kind:'and', clauses: Expr[] }      // 隐式合取
//   or    { kind:'or',  clauses: Expr[] }
//   not   { kind:'not', expr: Expr }
//   cmp   { kind:'cmp', field:'a.b', op:'eq'|'ne'|'gt'|'gte'|'lt'|'lte'|'in'|'nin'|'contains'|'between', value }
export function queryNode(where) {
  return { kind: 'query', where: where ?? andNode([]) };
}
export function andNode(clauses) {
  return { kind: 'and', clauses };
}
export function orNode(clauses) {
  return { kind: 'or', clauses };
}
export function notNode(expr) {
  return { kind: 'not', expr };
}
export function cmpNode(field, op, value) {
  return { kind: 'cmp', field, op, value };
}

function isAstNode(v) {
  return v !== null && typeof v === 'object' && typeof v.kind === 'string';
}

// ---------- 普通参数对象 -> AST ----------
// 每个自有键都成为一个条件：标量 -> eq；标量数组 -> in；
// 嵌套对象/对象数组按路径递归展开（a.b、items[0].sku），
// 保证深层维度同样进入 AST 与键。
export function astFromParams(params, fieldPrefix = '') {
  if (params == null) return queryNode(andNode([]));
  if (isAstNode(params)) return toQueryAst(params);
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('查询必须是参数对象或查询 AST 节点');
  }
  const clauses = [];
  for (const key of Object.keys(params).sort()) {
    const path = fieldPrefix ? `${fieldPrefix}.${key}` : key;
    appendParamClauses(clauses, path, params[key]);
  }
  return queryNode(andNode(clauses));
}

function appendParamClauses(clauses, path, value) {
  if (value === undefined) return; // 未提供的参数等价于无此条件
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    clauses.push(cmpNode(path, 'eq', value));
    return;
  }
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v))) {
      clauses.push(cmpNode(path, 'in', value));
    } else {
      value.forEach((item, i) => appendParamClauses(clauses, `${path}[${i}]`, item));
    }
    return;
  }
  if (value instanceof Date) {
    clauses.push(cmpNode(path, 'eq', value.toISOString()));
    return;
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value).sort()) {
      appendParamClauses(clauses, `${path}.${k}`, value[k]);
    }
    return;
  }
  // 函数 / symbol / bigint 等无法成为查询条件： fail closed，
  // 宁可直接抛错也不允许该维度悄悄从键里消失。
  throw new TypeError(`不支持的查询值类型 ${typeof value} @ ${path}`);
}

// 解析 application/x-www-form-urlencoded 风格的查询串（? 可有可无）
export function parseQueryString(s) {
  const out = {};
  const str = String(s ?? '').replace(/^\?/, '');
  if (!str) return out;
  for (const pair of str.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawVal = eq === -1 ? '' : pair.slice(eq + 1);
    const key = decodeURIComponent(rawKey.replace(/\+/g, '%20'));
    const val = decodeURIComponent(rawVal.replace(/\+/g, '%20'));
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = Array.isArray(out[key]) ? [...out[key], val] : [out[key], val];
    } else {
      out[key] = val;
    }
  }
  return out;
}

// 任意查询输入（AST 节点 / 参数对象 / 查询串）统一成 query AST
export function toQueryAst(input) {
  if (input == null) return queryNode(andNode([]));
  if (typeof input === 'string') return astFromParams(parseQueryString(input));
  if (isAstNode(input)) {
    if (input.kind === 'query') return input;
    return queryNode(input); // 单个表达式节点包成 query
  }
  return astFromParams(input);
}

// ---------- 规范序列化：对象键递归排序，数组保序 ----------
// 数组顺序保留：查询值的顺序可能承载语义（如排序参数、批量 id 顺序），
// 保守地不做价值重排——漏维度/错合并的代价远大于少合并。
export function canonicalStringify(value) {
  return stringify(canonicalize(value));
}

// keyOf 的兼容入口：对普通参数做深层键排序的规范 JSON，
// 扁平对象的输出与旧 keyOf 形状一致（{"a":1,"b":2}），但嵌套不再被
// JSON.stringify 的白名单 replacer 丢掉。
export function keyOfParts(parts) {
  return canonicalStringify(parts ?? {});
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Date) return { __canonical_type__: 'Date', value: value.toISOString() };
  const out = {};
  for (const k of Object.keys(value).sort()) {
    const v = value[k];
    if (v === undefined) continue;
    out[k] = canonicalize(v);
  }
  return out;
}

function stringify(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return JSON.stringify(v);
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(v)) throw new TypeError('查询键不允许 NaN/Infinity 数值');
    return String(v);
  }
  if (t === 'undefined') return 'null';
  if (Array.isArray(v)) return `[${v.map(stringify).join(',')}]`;
  if (t === 'object') {
    return `{${Object.keys(v)
      .map((k) => `${JSON.stringify(k)}:${stringify(v[k])}`)
      .join(',')}}`;
  }
  throw new TypeError(`无法序列化的键值类型: ${t}`);
}

// ---------- 区分性字段自动采集 ----------
// 遍历 AST 收集所有条件引用到的字段路径；不依赖任何人工字段清单。
// 未知节点形态走保守的对象遍历，避免未来新增节点类型时漏采。
export function collectDiscriminants(node) {
  const fields = new Set();
  const walk = (n) => {
    if (n == null || typeof n !== 'object') return;
    switch (n.kind) {
      case 'query':
        walk(n.where);
        break;
      case 'and':
      case 'or':
        for (const c of n.clauses ?? []) walk(c);
        break;
      case 'not':
        walk(n.expr);
        break;
      case 'cmp':
        if (typeof n.field === 'string' && n.field) fields.add(n.field);
        break;
      default:
        for (const v of Object.values(n)) {
          if (v && typeof v === 'object') walk(v);
        }
    }
  };
  walk(toQueryAst(node));
  return [...fields].sort();
}

function walkCmps(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  switch (node.kind) {
    case 'query': walkCmps(node.where, out); break;
    case 'and':
    case 'or':
      for (const c of node.clauses ?? []) walkCmps(c, out);
      break;
    case 'not': walkCmps(node.expr, out); break;
    case 'cmp': out.push(node); break;
    default:
      for (const v of Object.values(node)) if (v && typeof v === 'object') walkCmps(v, out);
  }
  return out;
}

// 从查询中取出租户维度（顶层同名字段优先）；查不到返回 null。
export function extractTenant(input, { fields = DEFAULT_TENANT_FIELDS } = {}) {
  const candidates = new Set(fields.map((f) => String(f).toLowerCase()));
  const cmps = walkCmps(toQueryAst(input));
  const top = cmps.find((c) => !c.field.includes('.') && candidates.has(c.field.toLowerCase()));
  const hit = top
    ?? cmps.find((c) => {
      const last = String(c.field).split('.').pop().replace(/\[.*$/, '');
      return candidates.has(last.toLowerCase());
    });
  return hit ? { field: hit.field, op: hit.op, value: hit.value } : null;
}

// ---------- 统一键构造：合并键与缓存键的唯一来源 ----------
//   buildQueryKey('GET /api/orders', { tenantId:'t1', userId:'u1' })
//   -> "GET /api/orders\u001f{整棵 AST 的规范串}"
// 接口名是第一维度，AST 覆盖参数里的全部区分性字段（含租户）。
export function buildQueryKey(api, query, { keyVersion } = {}) {
  const ast = toQueryAst(query);
  const apiPart = api == null ? '' : String(api);
  let key = `${apiPart}${KEY_SEP}${canonicalStringify(ast)}`;
  if (keyVersion != null) key += `${KEY_SEP}v${keyVersion}`;
  return key;
}

// 语义别名，便于调用方按「查询键」阅读
export const queryKey = buildQueryKey;
export const keyFromQuery = buildQueryKey;
