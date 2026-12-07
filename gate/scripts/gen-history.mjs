#!/usr/bin/env node
// 生成 gate/data/history-6m.json：固定种子的过去半年故障记录。
// 用法：node gate/scripts/gen-history.mjs [输出路径]
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateHistory } from '../src/history.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = process.argv[2]
  ? resolve(process.cwd(), process.argv[2])
  : resolve(here, '..', 'data', 'history-6m.json');

const history = generateHistory();
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
console.log(`wrote ${outPath}`);
console.log(JSON.stringify(history.meta.counts, null, 2));
console.log(`range ${history.meta.startIso} .. ${history.meta.endIso}`);
