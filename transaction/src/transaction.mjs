
// 事务：显式 begin/commit/rollback，嵌套用保存点，回滚要能撤销副作用
export function createTx() {
  let snapshot = new Map();
  let current = new Map();
  const stack = [];
  return {
    set(k, v) { current.set(k, v); },
    get(k) { return current.get(k); },
    begin() {
      stack.push(new Map(current));
      return stack.length;
    },
    commit() {
      if (!stack.length) throw new Error('no active transaction');
      stack.pop();
      return stack.length;
    },
    rollback() {
      if (!stack.length) throw new Error('no active transaction');
      current = stack.pop();
      return stack.length;
    },
    depth() { return stack.length; },
    snapshot() { return Object.fromEntries(current); },
  };
}

// 业务操作包在事务里：回调抛错就自动回滚
export async function inTransaction(tx, fn) {
  tx.begin();
  try {
    const result = await fn();
    tx.commit();
    return result;
  } catch (err) {
    tx.rollback();
    throw err;
  }
}
