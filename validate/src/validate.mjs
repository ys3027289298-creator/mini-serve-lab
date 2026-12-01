
// 公共入口：schema 驱动的请求体校验
// schema 节点：{ type, rules, fields, items, strict, minItems, maxItems, desc }
// 同一份 schema 既可用于 validate，也可用于 toMarkdown 生成文档
import { validateField } from './engine-field.mjs';
import { validateTable, compile } from './engine-table.mjs';
import { rules } from './rules.mjs';
import { toMarkdown } from './docgen.mjs';

export { rules, toMarkdown, compile };

// 严格模式灰度比例 = 错误率 / 版本覆盖率，结果裁剪到 [0, 1]
// 例：错误率 1%、该版本覆盖 25% -> 4%
export function grayRatio(errorRate, versionCoverage) {
  if (!(versionCoverage > 0)) throw new RangeError('versionCoverage 必须大于 0');
  if (errorRate < 0) throw new RangeError('errorRate 不能为负');
  return Math.min(1, errorRate / versionCoverage);
}

// 旧版 schema（{ 字段: [规则...] }）走独立运行器，逐字保留旧语义：
// 缺值也跑全部规则、null 输入逐字段报错、返回 { 字段: [消息...] } 与 __unknown
function isLegacy(schema) {
  return (
    schema &&
    typeof schema === 'object' &&
    !Array.isArray(schema) &&
    !schema.type &&
    !schema.fields &&
    !schema.items &&
    !schema.rules
  );
}

function legacyValidate(legacy, input, { strict = false } = {}) {
  const errors = {};
  const out = {};
  for (const [key, checks] of Object.entries(legacy)) {
    const v = input?.[key];
    for (const fn of checks) {
      const msg = fn(v);
      if (msg) (errors[key] ||= []).push(msg);
    }
    if (errors[key] === undefined) out[key] = v;
  }
  if (strict) {
    const allowed = new Set(Object.keys(legacy));
    for (const k of Object.keys(input || {})) {
      if (!allowed.has(k)) (errors.__unknown ||= []).push(k);
    }
  }
  return { ok: Object.keys(errors).length === 0, errors, value: out };
}

export function validate(schema, input, options = {}) {
  if (isLegacy(schema)) {
    return legacyValidate(schema, input, options);
  }
  const engine = options.engine || 'field';
  return engine === 'table' ? validateTable(schema, input, options) : validateField(schema, input, options);
}

// 双引擎跑同一份请求体，校验错误集合（path+rule+message）完全一致
export function bothEngines(schema, input, options = {}) {
  const a = validateField(schema, input, options);
  const b = validateTable(schema, input, options);
  const key = (e) => `${e.path}|${e.rule}|${e.message}`;
  const same = JSON.stringify(a.errors.map(key).sort()) === JSON.stringify(b.errors.map(key).sort());
  return { same, field: a, table: b };
}
