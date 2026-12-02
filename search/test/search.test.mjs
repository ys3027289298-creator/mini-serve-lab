
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, createIndex } from '../src/search.mjs';

test('英文按词切', () => {
  assert.deepEqual(tokenize('Hello World'), ['hello', 'world']);
});
test('中文按二元切', () => {
  assert.deepEqual(tokenize('全文检索'), ['全文', '文检', '检索']);
});
test('单字中文保留', () => {
  assert.deepEqual(tokenize('好'), ['好']);
});
test('混合文本两种都切', () => {
  const r = tokenize('用 redis 缓存');
  assert.ok(r.includes('redis'));
  assert.ok(r.includes('缓存'));
});

test('添加文档', () => {
  const ix = createIndex();
  assert.equal(ix.add('d1', 'hello world'), 1);
});
test('重复 add 是替换', () => {
  const ix = createIndex();
  ix.add('d1', 'a'); ix.add('d1', 'b');
  assert.equal(ix.size, 1);
});
test('删除文档', () => {
  const ix = createIndex();
  ix.add('d1', 'a');
  assert.equal(ix.remove('d1'), true);
  assert.equal(ix.size, 0);
});
test('删除不存在返回 false', () => {
  assert.equal(createIndex().remove('x'), false);
});
test('单命中', () => {
  const ix = createIndex();
  ix.add('d1', 'redis cache');
  ix.add('d2', 'postgres db');
  const r = ix.search('redis');
  assert.equal(r[0].id, 'd1');
});
test('多文档按分排序', () => {
  const ix = createIndex();
  ix.add('d1', 'redis redis cache');
  ix.add('d2', 'redis');
  const r = ix.search('redis');
  assert.equal(r[0].id, 'd1');
});
test('无命中返回空', () => {
  const ix = createIndex();
  ix.add('d1', 'abc');
  assert.deepEqual(ix.search('zzz'), []);
});
test('罕见词权重更高', () => {
  const ix = createIndex();
  ix.add('d1', 'common rare');
  ix.add('d2', 'common');
  ix.add('d3', 'common');
  const r = ix.search('rare');
  assert.equal(r[0].id, 'd1');
});
test('高亮加标记', () => {
  const ix = createIndex();
  ix.add('d1', 'hello world');
  assert.equal(ix.highlight('d1', 'world'), 'hello [world]');
});
test('高亮不存在文档返回 null', () => {
  assert.equal(createIndex().highlight('x', 'a'), null);
});
