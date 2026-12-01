
// 查询构建：条件组合、参数化、分页、防注入
export function createQuery(table) {
  const st = { table, where: [], params: [], order: [], limit: null, offset: 0 };
  const api = {
    where(col, op, val) {
      const allowed = ['=', '>', '<', '>=', '<=', '!=', 'in', 'like'];
      if (!allowed.includes(op)) throw new Error('bad op: ' + op);
      // 列名只允许标识符，防止拼进 SQL
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) throw new Error('bad column: ' + col);
      if (op === 'in') {
        const arr = Array.isArray(val) ? val : [];
        st.where.push(`${col} IN (${arr.map(() => '?').join(',')})`);
        st.params.push(...arr);
      } else {
        st.where.push(`${col} ${op} ?`);
        st.params.push(val);
      }
      return api;
    },
    orderBy(col, dir = 'asc') {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) throw new Error('bad column: ' + col);
      const d = String(dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
      st.order.push(`${col} ${d}`);
      return api;
    },
    page(n, size) {
      if (n < 1 || size < 1) throw new Error('bad page');
      st.limit = size;
      st.offset = (n - 1) * size;
      return api;
    },
    toSQL() {
      let sql = `SELECT * FROM ${table}`;
      if (st.where.length) sql += ' WHERE ' + st.where.join(' AND ');
      if (st.order.length) sql += ' ORDER BY ' + st.order.join(', ');
      if (st.limit !== null) sql += ` LIMIT ${st.limit} OFFSET ${st.offset}`;
      return { sql, params: [...st.params] };
    },
  };
  return api;
}
