
// 分页链接：头拼装、相对地址、游标与偏移
export function build(base, { page, perPage, total }, { rel = 'self' } = {}) {
  const pages = perPage > 0 ? Math.ceil(total / perPage) : 1;
  const links = [];
  const url = (p) => `${base}${base.includes('?') ? '&' : '?'}page=${p}&per_page=${perPage}`;
  if (page > 1) links.push({ rel: 'first', url: url(1) }, { rel: 'prev', url: url(page - 1) });
  if (page < pages) links.push({ rel: 'next', url: url(page + 1) }, { rel: 'last', url: url(pages) });
  links.push({ rel: 'self', url: url(page) });
  return { pages, header: links.map((l) => `<${l.url}>; rel="${l.rel}"`).join(', ') };
}

// 游标：下一页靠「上一页末条的键」，不能靠页码
export function cursor(base, lastKey, { limit = 20 } = {}) {
  if (lastKey === null || lastKey === undefined) {
    return { url: `${base}${base.includes('?') ? '&' : '?'}limit=${limit}`, hasCursor: false };
  }
  const sep = base.includes('?') ? '&' : '?';
  return { url: `${base}${sep}cursor=${encodeURIComponent(lastKey)}&limit=${limit}`, hasCursor: true };
}

// 页码越界：超过总页数要夹回最后一页，而不是返回空
export function clampPage(page, pages) {
  if (!(pages > 0)) return 1;
  return Math.max(1, Math.min(pages, page));
}

// 总数：偏移分页要算总数才知道有几页，游标分页可以不返回
export function needsTotal(strategy) {
  return strategy === 'offset';
}
