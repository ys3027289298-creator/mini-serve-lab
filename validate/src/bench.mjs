
// 基准：同一 schema、同一请求体，两种引擎各跑一次，按耗时排序选实现。
// 成本模型：T(N) = N(元素数) × R(每元素规则数) × t(单条规则耗时)
import { performance } from 'node:perf_hooks';
import { validateField } from './engine-field.mjs';
import { validateTable, compile } from './engine-table.mjs';
import { required, int, min, max, len, pattern, oneOf } from './rules.mjs';

// 场景一：嵌套订单，每元素 R=11（id 2 + amount 2 + sku 2 + 嵌套 item 5）
const nestedSchema = {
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
const NESTED_R = 11;

// 场景二：宽表元素，10 个字段各 4 条规则，R=40。
// 结构签名成本只与字段数有关、与规则数无关，用来展示 R 增大时结构复用的优势
const WIDE_R = 40;
const wideSchema = {
  type: 'object',
  fields: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        fields: Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [
            `f${i}`,
            {
              type: i % 2 ? 'number' : 'string',
              rules: i % 2
                ? [required(), int(), min(0), max(1_000_000)]
                : [required(), len(4), pattern(/^[A-Z0-9]+$/), oneOf(['ABCD', 'WXYZ'])],
            },
          ])
        ),
      },
    },
  },
};

function makeNested(n, { dirtyIndex = -1 } = {}) {
  const orders = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    amount: 99.9,
    sku: 'SKU12345',
    items: [{ sku: 'SKU12345', qty: 2 }],
  }));
  if (dirtyIndex >= 0) orders[dirtyIndex].sku = 'BAD'; // 同类型、仅取值违规
  return { orders };
}

function makeWide(n, { dirtyIndex = -1 } = {}) {
  const rows = Array.from({ length: n }, () => ({
    ...Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`f${i}`, i % 2 ? i : 'ABCD'])
    ),
  }));
  if (dirtyIndex >= 0) rows[dirtyIndex].f0 = 'BAD!!'; // 同类型、仅取值违规
  return { rows };
}

function percentile(xs, p) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
}

function timeit(fn, runs = 15, warmup = 5) {
  for (let i = 0; i < warmup; i++) fn();
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  // 用 P95 而非单次 max：GC/JIT 抖动的单点离群值不应主导上界
  return { median: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: Math.max(...samples) };
}

// 对 N 做最小二乘，斜率 = 每元素毫秒；单条规则耗时 t = 斜率 / R
function slope(rows, col) {
  const xs = rows.map((r) => r.n);
  const ys = rows.map((r) => r[col]);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const num = xs.reduce((acc, x, i) => acc + (x - mx) * (ys[i] - my), 0);
  const den = xs.reduce((acc, x) => acc + (x - mx) ** 2, 0);
  return num / den;
}

const sizes = [1000, 2000, 4000, 8000];
const N_MAX = 8000;

function benchScenario(name, schema, rPerElement, makeBody) {
  const compiled = compile(schema);
  const rows = sizes.map((n) => {
    const body = makeBody(n);
    return {
      n,
      fieldFull: timeit(() => validateField(schema, body)).median,
      tableFull: timeit(() => validateTable(schema, body, { compiled })).median,
      fieldStructural: timeit(() => validateField(schema, body, { arrayMode: 'structural' })).median,
      tableStructural: timeit(
        () => validateTable(schema, body, { arrayMode: 'structural', compiled })
      ).median,
    };
  });

  const perElement = {
    field: slope(rows, 'fieldFull'),
    table: slope(rows, 'tableFull'),
  };
  const nsPerRule = {
    field: (perElement.field / rPerElement) * 1e6,
    table: (perElement.table / rPerElement) * 1e6,
  };

  // N_MAX 处两引擎各 15 次的 P95（旁证，不主导上界）
  const worstBody = makeBody(N_MAX);
  const p95 = Math.max(
    timeit(() => validateField(schema, worstBody)).p95,
    timeit(() => validateTable(schema, worstBody, { compiled })).p95
  );
  // 模型上界：较慢引擎的每元素耗时 × N，先加 15% 拟合余量再整体 ×2 兜住 GC/抖动
  const modelBoundMs = N_MAX * Math.max(perElement.field, perElement.table) * 1.15 * 2;
  const upperBoundMs = Math.ceil(Math.max(modelBoundMs, p95 * 1.2));

  const last = rows.at(-1);
  const pick = last.fieldFull <= last.tableFull ? 'field' : 'table';

  // 尾部哨兵：末元素的同类型取值违规必须被结构模式抓到
  const tail = validateField(schema, makeBody(N_MAX, { dirtyIndex: N_MAX - 1 }), {
    arrayMode: 'structural',
  });
  const tailCaught = tail.ok === false;

  // 取舍的代价（如实记录）：中间元素的同构取值违规，结构模式会漏
  const mid = validateField(schema, makeBody(N_MAX, { dirtyIndex: N_MAX >> 1 }), {
    arrayMode: 'structural',
  });
  const midValueViolationMissed = mid.ok === true;

  return {
    name,
    rulesPerElement: rPerElement,
    rows,
    nsPerRule,
    bound: {
      n: N_MAX,
      modelBoundMs: Math.round(modelBoundMs * 100) / 100,
      observedP95Ms: Math.round(p95 * 100) / 100,
      upperBoundMs,
    },
    pick,
    compareAtMax: { fieldFull: last.fieldFull, tableFull: last.tableFull },
    structuralSpeedup: {
      field: Math.round((last.fieldFull / last.fieldStructural) * 10) / 10,
      table: Math.round((last.tableFull / last.tableStructural) * 10) / 10,
    },
    tailCaught,
    midValueViolationMissed,
  };
}

const result = {
  runs: 15,
  scenarios: [
    benchScenario('nested-R11', nestedSchema, NESTED_R, (n, opts) => makeNested(n, opts)),
    benchScenario('wide-R40', wideSchema, WIDE_R, (n, opts) => makeWide(n, opts)),
  ],
};

export function runBenchmark() {
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(result, null, 2));
}
