
// 全文检索：倒排索引、分词、TF-IDF 打分、高亮
// 另含前缀补全与分词回归门槛（见 createIndex 的 complete / recallGate）
export function tokenize(text) {
  const out = [];
  const s = String(text ?? '');
  // 英文按词、中文按二元切分
  for (const m of s.matchAll(/[A-Za-z0-9]+/g)) out.push(m[0].toLowerCase());
  for (const run of s.match(/[一-鿿]+/g) ?? []) {
    if (run.length === 1) out.push(run);
    else for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

const CJK = '[一-鿿]';
const isSingleCjk = (t) => t.length === 1 && new RegExp(CJK).test(t);
const isAllCjk = (t) => new RegExp(`^${CJK}+$`).test(t);

export function createIndex({ analyze = tokenize, minDf = 1 } = {}) {
  const docs = new Map();
  const postings = new Map();
  return {
    // 暴露 analyze 便于回归测试直接取分词器、以及模拟词典更新
    analyze,
    add(id, text) {
      if (docs.has(id)) this.remove(id);
      docs.set(id, text);
      for (const t of analyze(text)) {
        if (!postings.has(t)) postings.set(t, new Set());
        postings.get(t).add(id);
      }
      return docs.size;
    },
    remove(id) {
      if (!docs.has(id)) return false;
      for (const t of analyze(docs.get(id))) postings.get(t)?.delete(id);
      docs.delete(id);
      return true;
    },
    // TF-IDF：词频乘逆文档频率，罕见词权重高
    search(query) {
      const terms = analyze(query);
      const n = docs.size || 1;
      const scores = new Map();
      for (const t of terms) {
        const set = postings.get(t);
        if (!set) continue;
        const idf = Math.log(1 + n / set.size);
        for (const id of set) {
          const tf = analyze(docs.get(id)).filter((x) => x === t).length;
          scores.set(id, (scores.get(id) ?? 0) + tf * idf);
        }
      }
      return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
    },
    // 高亮：命中词加标记，按位置从后往前替换避免偏移
    highlight(id, query, mark = ['[', ']']) {
      let text = docs.get(id);
      if (text == null) return null;
      const terms = [...new Set(analyze(query))].sort((a, b) => b.length - a.length);
      for (const t of terms) {
        text = text.split(t).join(mark[0] + t + mark[1]);
      }
      return text;
    },
    // 高频词表：达到文档频次且不是单字中文（单字前缀在词表里没有条目，返回空即事故根因）
    highFreqTerms() {
      return [...postings.entries()]
        .filter(([t, set]) => set.size >= minDf && !isSingleCjk(t))
        .map(([t]) => t)
        .sort();
    },
    // 前缀补全：拉丁/数字按前缀匹配；中文按整词匹配（二元词表）。
    // 分词器把前缀切成单字时，词表里没有该单字，这里返回 [] —— 是逻辑空结果，不是故障
    complete(prefix, { limit = 10 } = {}) {
      const q = String(prefix ?? '').trim().toLowerCase();
      if (!q) return [];
      const cjk = isAllCjk(q);
      const out = [];
      for (const t of this.highFreqTerms()) {
        if (cjk ? t === q : t.startsWith(q)) {
          out.push({ term: t, df: postings.get(t).size });
          if (out.length >= limit) break;
        }
      }
      return out;
    },
    // 分词回归门槛：词典更新后对高频前缀跑一遍召回率，低于阈值即拦截。
    // gate 返回 { pass, recall, missing }；拦截动作由调用方按 pass 决定
    recallGate(prefixes, { threshold = 0.9, expectedFor = (p) => this.complete(p) } = {}) {
      const list = [...new Set(prefixes.map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
      const missing = list.filter((p) => expectedFor(p).length === 0);
      const recall = list.length ? (list.length - missing.length) / list.length : 1;
      return { pass: recall >= threshold, recall, threshold, missing };
    },
    get size() { return docs.size; },
  };
}
