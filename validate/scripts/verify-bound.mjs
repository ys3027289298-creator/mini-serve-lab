
// 独立复核：基准公布的上界能否兜住全新采样（默认 30 轮 × 两引擎）
// 用法：node scripts/verify-bound.mjs
import { performance } from 'node:perf_hooks';
import { runBenchmark } from '../src/bench.mjs';
import { validateField } from '../src/engine-field.mjs';
import { validateTable, compile } from '../src/engine-table.mjs';
import { required, int, min, len } from '../src/rules.mjs';

const schema = {
  type: 'object',
  fields: {
    orders: {
      type: 'array',
      rules: [required()],
      items: {
        type: 'object',
        fields: {
          id: { type: 'number', rules: [required(), int()] },
          amount: { type: 'number', rules: [required(), min(0)] },
          sku: { type: 'string', rules: [required(), len(8)] },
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

const N = 8000;
const body = {
  orders: Array.from({ length: N }, (_, i) => ({
    id: i + 1,
    amount: 99.9,
    sku: 'SKU12345',
    items: [{ sku: 'SKU12345', qty: 2 }],
  })),
};
const compiled = compile(schema);
const bench = runBenchmark();

for (const sc of bench.scenarios) {
  const bound = sc.bound.upperBoundMs;
  let maxMs = 0;
  let violations = 0;
  for (let i = 0; i < 30; i++) {
    let t = performance.now();
    validateField(schema, body);
    maxMs = Math.max(maxMs, performance.now() - t);
    t = performance.now();
    validateTable(schema, body, { compiled });
    maxMs = Math.max(maxMs, performance.now() - t);
    if (maxMs > bound) violations++;
  }
  console.log(
    `${sc.name}: 上界 ${bound}ms，60 次采样最大 ${maxMs.toFixed(1)}ms，越界 ${violations} 次，余量 ${(
      (1 - maxMs / bound) * 100
    ).toFixed(0)}%`
  );
}
