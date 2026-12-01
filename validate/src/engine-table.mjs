
// 实现 B（table）：先把 schema 编译成一张扁平判定表（每个节点一行，数组元素路径用 * 占位），
// 校验时一次扫描、按当前路径查表分派，规则只编译一次，所有数组元素复用同一行。
import { isPlainObject, typeName, typeOk, validateElements, sortErrors } from './internal.mjs';

function kindOf(node) {
  if (node.type === 'array' || node.items) return 'array';
  if (node.type === 'object' || node.fields) return 'object';
  return 'leaf';
}

// 编译：schema 树 -> Map<模式路径, 判定行>
export function compile(schema) {
  const table = new Map();
  const emit = (node, pattern) => {
    const row = {
      pattern,
      node,
      kind: kindOf(node),
      required: (node.rules || []).some((r) => r.ruleName === 'required'),
      type: node.type,
      rules: node.rules || [],
      strict: node.strict,
      fields: node.fields || null,
      items: node.items || null,
    };
    table.set(pattern.join('.'), row);
    if (row.kind === 'object') {
      for (const [key, child] of Object.entries(node.fields || {})) {
        emit(child, pattern.concat(key));
      }
    }
    if (row.kind === 'array' && node.items) {
      emit(node.items, pattern.concat('*'));
    }
  };
  emit(schema, []);
  return table;
}

// 实际路径 -> 表模式路径：数字下标段统一替换为 *
function patternOf(segments) {
  return segments.map((s) => (typeof s === 'number' ? '*' : s));
}

export function validateTable(schema, input, options = {}) {
  const table = options.compiled || compile(schema);
  const ctx = { strict: options.strict ?? false, arrayMode: options.arrayMode || 'full', errors: [] };

  const scan = (row, value, segments) => {
    if (row.required) {
      const requiredRule = row.rules.find((r) => r.ruleName === 'required');
      const msg = requiredRule(value);
      if (msg) {
        ctx.errors.push({ segments, rule: 'required', message: msg });
        return;
      }
    } else if (value === undefined || value === null) {
      return;
    }

    if (row.type && !typeOk(row.type, value)) {
      ctx.errors.push({
        segments,
        rule: 'type',
        message: `类型必须是 ${row.type}，实际为 ${typeName(value)}`,
      });
      return;
    }

    for (const fn of row.rules) {
      if (fn.ruleName === 'required') continue;
      const msg = fn(value);
      if (msg) ctx.errors.push({ segments, rule: fn.ruleName || 'rule', message: msg });
    }

    if (row.kind === 'object') {
      if (!isPlainObject(value)) return;
      for (const [key, child] of Object.entries(row.fields || {})) {
        // 实际路径里的数字下标要还原成模式 * 再查表
        const childRow = table.get(patternOf(segments.concat(key)).join('.'));
        scan(childRow, value[key], segments.concat(key));
      }
      const strict = row.strict ?? ctx.strict;
      if (strict) {
        const allowed = new Set(Object.keys(row.fields || {}));
        for (const key of Object.keys(value)) {
          if (!allowed.has(key)) {
            ctx.errors.push({ segments: segments.concat(key), rule: 'unknown', message: '未知字段' });
          }
        }
      }
    }

    if (row.kind === 'array') {
      if (!Array.isArray(value)) return;
      if (Number.isInteger(row.node.minItems) && value.length < row.node.minItems) {
        ctx.errors.push({
          segments,
          rule: 'minItems',
          message: `元素个数不能少于 ${row.node.minItems}`,
        });
      }
      if (Number.isInteger(row.node.maxItems) && value.length > row.node.maxItems) {
        ctx.errors.push({
          segments,
          rule: 'maxItems',
          message: `元素个数不能多于 ${row.node.maxItems}`,
        });
      }
      // 结构签名需要原始 item 节点；行在表中按模式路径复用
      validateElements(
        row.node,
        value,
        segments,
        (itemNode, itemValue, itemSegments) => {
          const itemRow = table.get(patternOf(itemSegments).join('.'));
          scan(itemRow, itemValue, itemSegments);
        },
        ctx
      );
    }
  };

  scan(table.get(''), input, []);
  return { ok: ctx.errors.length === 0, errors: sortErrors(ctx.errors), value: input };
}
