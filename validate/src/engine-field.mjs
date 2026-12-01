
// 实现 A（field）：规则挂在字段节点上，校验时递归解释 schema，逐字段跑规则。
import { isPlainObject, typeName, typeOk, validateElements, sortErrors } from './internal.mjs';

function runRules(node, v, segments, errors) {
  for (const fn of node.rules || []) {
    const msg = fn(v);
    if (msg) errors.push({ segments, rule: fn.ruleName || 'rule', message: msg });
  }
}

function walk(node, value, segments, ctx) {
  // 必填先判，缺值不再跑类型与后续规则
  const requiredRule = (node.rules || []).find((r) => r.ruleName === 'required');
  if (requiredRule) {
    const msg = requiredRule(value);
    if (msg) {
      ctx.errors.push({ segments, rule: 'required', message: msg });
      return;
    }
  } else if (value === undefined || value === null) {
    return; // 非必填且缺值
  }

  if (node.type && !typeOk(node.type, value)) {
    ctx.errors.push({
      segments,
      rule: 'type',
      message: `类型必须是 ${node.type}，实际为 ${typeName(value)}`,
    });
    return;
  }

  runRules(node, value, segments, ctx.errors);

  if (node.type === 'object' || node.fields) {
    if (!isPlainObject(value)) return;
    for (const [key, child] of Object.entries(node.fields || {})) {
      walk(child, value[key], segments.concat(key), ctx);
    }
    const strict = node.strict ?? ctx.strict;
    if (strict) {
      const allowed = new Set(Object.keys(node.fields || {}));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
          ctx.errors.push({
            segments: segments.concat(key),
            rule: 'unknown',
            message: '未知字段',
          });
        }
      }
    }
  }

  if (node.type === 'array' || node.items) {
    if (!Array.isArray(value)) return;
    if (Number.isInteger(node.minItems) && value.length < node.minItems) {
      ctx.errors.push({
        segments,
        rule: 'minItems',
        message: `元素个数不能少于 ${node.minItems}`,
      });
    }
    if (Number.isInteger(node.maxItems) && value.length > node.maxItems) {
      ctx.errors.push({
        segments,
        rule: 'maxItems',
        message: `元素个数不能多于 ${node.maxItems}`,
      });
    }
    validateElements(node, value, segments, walk, ctx);
  }
}

// 返回原始输入（不做值转换），保持与旧实现一致
export function validateField(schema, input, options = {}) {
  const ctx = { strict: options.strict ?? false, arrayMode: options.arrayMode || 'full', errors: [] };
  walk(schema, input, [], ctx);
  return { ok: ctx.errors.length === 0, errors: sortErrors(ctx.errors), value: input };
}
