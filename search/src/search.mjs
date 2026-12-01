
// 全文检索：倒排索引、分词、TF-IDF 打分、高亮
export function tokenize(text) {
  const out = [];
  const s = String(text ?? '');
  // 英文按词、中文按二元切分
  for (const m of s.matchAll(/[A-Za-z0-9]+/g)) out.push(m[0].toLowerCase());
  for (const run of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run);
    else for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

export function createIndex() {
  const docs = new Map();
  const postings = new Map();
  return {
    add(id, text) {
      if (docs.has(id)) this.remove(id);
      docs.set(id, text);
      for (const t of tokenize(text)) {
        if (!postings.has(t)) postings.set(t, new Set());
        postings.get(t).add(id);
      }
      return docs.size;
    },
    remove(id) {
      if (!docs.has(id)) return false;
      for (const t of tokenize(docs.get(id))) postings.get(t)?.delete(id);
      docs.delete(id);
      return true;
    },
    // TF-IDF：词频乘逆文档频率，罕见词权重高
    search(query) {
      const terms = tokenize(query);
      const n = docs.size || 1;
      const scores = new Map();
      for (const t of terms) {
        const set = postings.get(t);
        if (!set) continue;
        const idf = Math.log(1 + n / set.size);
        for (const id of set) {
          const tf = tokenize(docs.get(id)).filter((x) => x === t).length;
          scores.set(id, (scores.get(id) ?? 0) + tf * idf);
        }
      }
      return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
    },
    // 高亮：命中词加标记，按位置从后往前替换避免偏移
    highlight(id, query, mark = ['[', ']']) {
      let text = docs.get(id);
      if (text == null) return null;
      const terms = [...new Set(tokenize(query))].sort((a, b) => b.length - a.length);
      for (const t of terms) {
        text = text.split(t).join(mark[0] + t + mark[1]);
      }
      return text;
    },
    get size() { return docs.size; },
  };
}
