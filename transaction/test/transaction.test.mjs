
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTx, inTransaction } from '../src/transaction.mjs';

test('提交后保留写入', async () => {
  const tx = createTx();
  tx.begin(); tx.set('a', 1); tx.commit();
  assert.equal(tx.get('a'), 1);
});
test('回滚后撤销写入', async () => {
  const tx = createTx();
  tx.begin(); tx.set('a', 1); tx.rollback();
  assert.equal(tx.get('a'), undefined);
});
test('回滚保留事务前的值', () => {
  const tx = createTx();
  tx.set('a', 1);
  tx.begin(); tx.set('a', 2); tx.rollback();
  assert.equal(tx.get('a'), 1);
});
test('嵌套回滚只撤销内层', () => {
  const tx = createTx();
  tx.begin(); tx.set('a', 1);
  tx.begin(); tx.set('b', 2); tx.rollback();
  assert.equal(tx.get('a'), 1);
  assert.equal(tx.get('b'), undefined);
  tx.commit();
});
test('嵌套提交保留两层写入', () => {
  const tx = createTx();
  tx.begin(); tx.set('a', 1);
  tx.begin(); tx.set('b', 2); tx.commit();
  tx.commit();
  assert.equal(tx.get('a'), 1);
  assert.equal(tx.get('b'), 2);
});
test('无事务时提交抛错', () => {
  assert.throws(() => createTx().commit(), /no active transaction/);
});
test('无事务时回滚抛错', () => {
  assert.throws(() => createTx().rollback(), /no active transaction/);
});
test('inTransaction 成功提交', async () => {
  const tx = createTx();
  const r = await inTransaction(tx, async () => { tx.set('a', 9); return 'ok'; });
  assert.equal(r, 'ok');
  assert.equal(tx.get('a'), 9);
  assert.equal(tx.depth(), 0);
});
test('inTransaction 抛错回滚', async () => {
  const tx = createTx();
  await assert.rejects(() => inTransaction(tx, async () => { tx.set('a', 9); throw new Error('x'); }));
  assert.equal(tx.get('a'), undefined);
  assert.equal(tx.depth(), 0);
});
test('快照反映当前状态', () => {
  const tx = createTx();
  tx.set('a', 1); tx.set('b', 2);
  assert.deepEqual(tx.snapshot(), { a: 1, b: 2 });
});
