
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validate,
  rules,
  grayRatio,
  toMarkdown,
  bothEngines,
} from '../src/validate.mjs';
import { required, int, min, len } from '../src/rules.mjs';

const schema = {
  type: 'object',
  fields: {
    name: { type: 'string', rules: [required(), len(3)] },
    orders: {
      type: 'array',
      rules: [required()],
      minItems: 1,
      items: {
        type: 'object',
        fields: {
          id: { type: 'number', rules: [required(), int()] },
          items: {
            type: 'array',
            items: {
              type: 'object',
              fields: {
                sku: { type: 'string', rules: [required(), len(8)] },
                qty: { type: 'number', rules: [required(), int(), min(1)] },
              },
            },
          },
        },
      },
    },
  },
};

const valid = {
  name: 'abc',
  orders: [
    { id: 1, items: [{ sku: 'SKU12345', qty: 2 }] },
    { id: 2, items: [{ sku: 'SKU67890', qty: 1 }] },
  ],
};

test('合法请求通过', () => {
  const r = validate(schema, structuredClone(valid));
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('嵌套数组错误路径：字段名.下标.字段名', () => {
  const body = structuredClone(valid);
  body.orders[1].items[0].sku = 'X';
  const r = validate(schema, body);
  assert.equal(r.ok, false);
  const path = r.errors.find((e) => e.rule === 'len').path;
  assert.equal(path, 'orders.1.items.0.sku');
});

test('第二个订单的 id 类型错，路径带下标', () => {
  const body = structuredClone(valid);
  body.orders[1].id = 1.5; // 仍是 number，type 通过，由 int 规则拦下
  const r = validate(schema, body);
  assert.equal(r.errors[0].path, 'orders.1.id');
  assert.equal(r.errors[0].rule, 'int');
});

test('id 传字符串，type 规则报错', () => {
  const body = structuredClone(valid);
  body.orders[1].id = 'x';
  const r = validate(schema, body);
  assert.equal(r.errors[0].path, 'orders.1.id');
  assert.equal(r.errors[0].rule, 'type');
});

test('缺失字段路径定位到具体字段', () => {
  const body = structuredClone(valid);
  delete body.orders[0].items[0].qty;
  const r = validate(schema, body);
  assert.ok(r.errors.some((e) => e.path === 'orders.0.items.0.qty' && e.rule === 'required'));
});

test('strict 模式未知字段也带可读路径', () => {
  const body = { ...structuredClone(valid), extra: 1 };
  const r = validate(schema, body, { strict: true });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.path === 'extra' && e.rule === 'unknown'));
});

test('非 strict 放行未知字段', () => {
  const body = { ...structuredClone(valid), extra: 1 };
  assert.equal(validate(schema, body).ok, true);
});

test('同一请求体校验两次，错误集合完全相同（确定性）', () => {
  const body = structuredClone(valid);
  body.orders[0].id = 'bad';
  body.orders[1].items[0].qty = 0;
  const a = validate(schema, body);
  const b = validate(schema, body);
  assert.deepEqual(a.errors, b.errors);
});

test('结构复用：同构元素不重复跑规则，错误集合与全量一致', () => {
  const r1 = validate(schema, structuredClone(valid));
  const r2 = validate(schema, structuredClone(valid), { arrayMode: 'structural' });
  assert.equal(r2.ok, r1.ok);
  assert.deepEqual(r2.errors, r1.errors);
});

test('结构复用：结构不一致的元素回退逐条，错误不漏', () => {
  const body = structuredClone(valid);
  body.orders.push({ id: 'oops', items: [{ sku: 'SKU00000', qty: 1 }] });
  const full = validate(schema, body);
  const structural = validate(schema, body, { arrayMode: 'structural' });
  assert.ok(full.errors.some((e) => e.path === 'orders.2.id'));
  assert.ok(structural.errors.some((e) => e.path === 'orders.2.id'));
});

test('尾部哨兵：结构模式仍能抓住最后一个元素的脏数据', () => {
  const body = structuredClone(valid);
  while (body.orders.length < 100) body.orders.push({ id: 9, items: [{ sku: 'SKU00000', qty: 1 }] });
  body.orders[99].id = 'tail-dirty';
  const r = validate(schema, body, { arrayMode: 'structural' });
  assert.ok(r.errors.some((e) => e.path === 'orders.99.id'));
});

test('minItems 约束生效且路径在数组本身', () => {
  const body = { name: 'abc', orders: [] };
  const r = validate(schema, body);
  assert.ok(r.errors.some((e) => e.path === 'orders' && e.rule === 'minItems'));
});

test('灰度比例 = 错误率 / 版本覆盖率，并裁剪到 1', () => {
  assert.equal(grayRatio(0.01, 0.25), 0.04);
  assert.equal(grayRatio(0.5, 0.25), 1);
  assert.throws(() => grayRatio(0.01, 0), RangeError);
});

test('一份 schema 生成 Markdown 文档，含点路径与数组 *', () => {
  const md = toMarkdown(schema);
  assert.match(md, /orders\.\*\.items\.\*\.sku/);
  assert.match(md, /\| 路径 \| 类型 \| 规则 \| 说明 \|/);
});

test('两个引擎对同一请求体给出同一错误集合', () => {
  const body = structuredClone(valid);
  body.orders[0].id = 'bad';
  body.orders[1].items[0].qty = 0;
  const { same } = bothEngines(schema, body, { strict: true });
  assert.equal(same, true);
});

test('两个引擎在结构模式下也一致且尾部脏数据都命中', () => {
  const body = structuredClone(valid);
  while (body.orders.length < 50) body.orders.push({ id: 9, items: [{ sku: 'SKU00000', qty: 1 }] });
  body.orders[49].items[0].sku = 'X';
  const { same } = bothEngines(schema, body, { arrayMode: 'structural' });
  assert.equal(same, true);
});

test('旧版扁平 schema 与 rules 仍可使用', () => {
  const legacy = { name: [rules.required, rules.len(3)], age: [rules.int, rules.min(0), rules.max(150)] };
  const r = validate(legacy, { name: 'ab', age: 200 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.name.includes('长度必须是 3'));
  assert.ok(r.errors.age.includes('不能大于 150'));
  const strict = validate(legacy, { name: 'abc', age: 1, x: 9 }, { strict: true });
  assert.deepEqual(strict.errors.__unknown, ['x']);
  assert.equal(validate(legacy, { name: 'abc', age: 1 }).ok, true);
});

test('规则工厂带 ruleName', () => {
  assert.equal(len(8).ruleName, 'len');
  assert.equal(required().ruleName, 'required');
  assert.equal(int().ruleName, 'int');
  assert.equal(min(0).ruleName, 'min');
});

// 模糊：随机结构与脏值，两个引擎的错误集合必须始终一致，且重复校验结果稳定
test('模糊 200 个随机请求体：双引擎一致 + 两次校验一致', () => {
  const rnd = (seed) => {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
  };
  const leafGen = (r) => {
    const x = r();
    if (x < 0.25) return Math.floor(r() * 100);
    if (x < 0.5) return r() < 0.5 ? 'ok' : 'X';
    if (x < 0.7) return null;
    if (x < 0.85) return 1.5;
    return { unexpected: true };
  };
  for (let seed = 1; seed <= 200; seed++) {
    const r = rnd(seed);
    const n = 1 + Math.floor(r() * 30);
    const orders = Array.from({ length: n }, () => ({
      id: leafGen(r),
      items: Array.from({ length: 1 + Math.floor(r() * 3) }, () => ({
        sku: leafGen(r),
        qty: leafGen(r),
      })),
    }));
    const body = { name: r() < 0.2 ? 'ab' : 'abc', orders };
    const strict = r() < 0.5;
    const mode = r() < 0.5 ? 'full' : 'structural';
    const { same, field, table } = bothEngines(schema, body, { strict, arrayMode: mode });
    assert.equal(same, true, `seed=${seed} 双引擎不一致`);
    const again = validate(schema, body, { strict, arrayMode: mode });
    assert.deepEqual(again.errors, field.errors, `seed=${seed} 重复校验不稳定`);
  }
});
