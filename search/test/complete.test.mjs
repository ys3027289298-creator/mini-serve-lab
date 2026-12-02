
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, createIndex } from '../src/search.mjs';

function seed() {
  const ix = createIndex();
  ix.add('d1', 'redis 缓存设计');
  ix.add('d2', 'redis 缓存穿透');
  ix.add('d3', 'mysql 索引');
  ix.add('d4', 'rabbitmq 消息队列');
  return ix;
}

test('拉丁前缀补全', () => {
  const r = seed().complete('red');
  assert.deepEqual(r, [{ term: 'redis', df: 2 }]);
});

test('中文二元词整词补全', () => {
  const r = seed().complete('缓存');
  assert.deepEqual(r, [{ term: '缓存', df: 2 }]);
});

test('单字中文前缀在高频词表无条目，逻辑空结果', () => {
  // 事故根因：词典把常见前缀切成单字，单字不进高频词表
  assert.deepEqual(seed().complete('缓'), []);
});

test('空前缀不补全', () => {
  assert.deepEqual(seed().complete('   '), []);
});

test('limit 截断', () => {
  const ix = createIndex();
  ix.add('a', 'cat'); ix.add('b', 'car'); ix.add('c', 'card');
  assert.equal(ix.complete('ca', { limit: 2 }).length, 2);
});

test('完整词搜索不受补全空结果影响（搜完整词仍是好的）', () => {
  const ix = seed();
  assert.equal(ix.complete('缓').length, 0);
  assert.equal(ix.search('缓存').length, 2);
});

test('回归门槛：健康分词器对高频前缀全召回', () => {
  const gate = seed().recallGate(['red', '缓存', '索引', 'mysql']);
  assert.equal(gate.pass, true);
  assert.equal(gate.recall, 1);
  assert.deepEqual(gate.missing, []);
});

test('回归门槛：词典更新把前缀切成单字，召回率低于阈值被拦', () => {
  // 模拟上周的坏词典：中文整体退回单字切分
  const badAnalyze = (text) => tokenize(text).flatMap((t) =>
    /^[一-鿿]+$/.test(t) ? [...t] : [t]
  );
  const ix = createIndex({ analyze: badAnalyze });
  ix.add('d1', 'redis 缓存设计');
  ix.add('d2', 'redis 缓存穿透');
  const gate = ix.recallGate(['red', '缓存', '设计']);
  assert.equal(gate.pass, false);
  assert.ok(gate.recall < gate.threshold);
  assert.deepEqual(gate.missing, ['缓存', '设计']);
});

test('回归门槛：部分召回跌破阈值同样拦截', () => {
  const ix = seed();
  const gate = ix.recallGate(['red', '缓存', '不存在', '也不存在'], { threshold: 0.9 });
  assert.equal(gate.pass, false);
  assert.equal(gate.recall, 0.5);
});

test('回归门槛阈值默认 0.9，可按可容忍度覆盖', () => {
  const ix = seed();
  const loose = ix.recallGate(['red', '缓存', '不存在'], { threshold: 0.6 });
  const strict = ix.recallGate(['red', '缓存', '不存在'], { threshold: 0.9 });
  assert.equal(loose.pass, true);
  assert.equal(strict.pass, false);
});

test('门槛去重且忽略空串', () => {
  const gate = seed().recallGate(['red', 'red', '', '  ']);
  assert.equal(gate.recall, 1);
  assert.deepEqual(gate.missing, []);
});

test('同一串输入重放两次，补全结果一致（确定性）', () => {
  const ix = seed();
  const a = ix.complete('red');
  const b = ix.complete('red');
  assert.deepEqual(a, b);
  assert.deepEqual(ix.recallGate(['red', '缓存']), ix.recallGate(['red', '缓存']));
});
