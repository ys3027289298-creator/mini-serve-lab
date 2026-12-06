// 分页漂移仿真：用同一个「抓取期间持续前插新商品」的剧本，
// 分别跑旧的 offset 遍历与新的复合键游标遍历，量化
// 重复 / 遗漏 / 集合一致性，作为「选游标」的实测依据。
//
// 顺序约定：旧 offset 接口按写入顺序【倒序】返回（最新商品在最前，
// 对应 ORDER BY created_at DESC, id DESC），所以前插的新商品会顶到列表头部，
// 偏移分页的第二页起点随之后移——正是题面描述的事故机理。
// 新游标按复合键【升序】遍历（公式：下一页起点 = 上一页最后一条的键之后），
// 方向不影响集合完整性。

import { offsetPage } from '../../pagination/src/pagination.mjs';
import {
  compareSortKey,
  cursorPageStrict,
  decodePageCursor,
  productSortKey,
  sortByKey,
} from '../../pagination/src/pagination.mjs';

function descSorted(rows, keyOf = productSortKey) {
  return sortByKey(rows, keyOf).reverse();
}

// 旧链路：严格按 offset 接口的语义翻页（next 由 offsetPage 给出），
// 每页取完后按剧本插入一批新商品（它们在倒序视图里位于最前）。
export function runOffsetCrawl(initialRows, { pageSize = 20, insertBatches = [], maxPages = 200 } = {}) {
  const store = initialRows.map((p) => ({ ...p }));
  const fetched = []; // 按抓取顺序的商品 id（含重复）
  const pageEvents = [];
  const seen = new Set();
  const duplicateIds = [];
  let cursorOffset = 0;
  let pageIndex = 0;

  while (pageIndex < maxPages) {
    const view = descSorted(store);
    const page = offsetPage(view, { offset: cursorOffset, limit: pageSize });
    if (page.items.length === 0) break;

    const ids = page.items.map((p) => p.id);
    pageEvents.push({ page: pageIndex, offset: cursorOffset, viewLength: view.length, ids });
    for (const p of page.items) {
      if (seen.has(p.id)) duplicateIds.push(p.id);
      else seen.add(p.id);
      fetched.push(p.id);
    }

    pageIndex += 1;
    const batch = insertBatches[pageIndex - 1];
    if (Array.isArray(batch) && batch.length) store.push(...batch.map((p) => ({ ...p })));

    if (page.next === null) break;
    cursorOffset = page.next;
  }

  const finalIds = store.map((p) => p.id);
  const finalSet = new Set(finalIds);
  const missingIds = finalIds.filter((id) => !seen.has(id));
  return {
    strategy: 'offset',
    pages: pageEvents.length,
    fetchedCount: fetched.length,
    uniqueCount: seen.size,
    duplicateCount: duplicateIds.length,
    duplicateIds: [...new Set(duplicateIds)],
    missingIds,
    missingCount: missingIds.length,
    finalCount: finalIds.length,
    missingRate: finalIds.length ? missingIds.length / finalIds.length : 0,
    duplicateRate: fetched.length ? duplicateIds.length / fetched.length : 0,
    pageEvents,
    collectedIds: fetched,
  };
}

// 新链路：严格游标遍历。同样在每页后应用插入剧本；
// 游标锚点是完整复合键，插入的新键只可能落在遍历方向的远端。
export function runCursorCrawl(initialRows, { pageSize = 20, insertBatches = [], maxPages = 200, keyOf = productSortKey } = {}) {
  const store = initialRows.map((p) => ({ ...p }));
  const fetched = [];
  const pageEvents = [];
  let cursor = null;
  let pageIndex = 0;

  for (; pageIndex < maxPages; pageIndex += 1) {
    const result = cursorPageStrict(store, { cursor, limit: pageSize, keyOf });
    if (!result.ok) {
      return { strategy: 'cursor', ok: false, error: result.error, pageEvents, fetchedIds: fetched };
    }
    const ids = result.items.map((p) => p.id);
    pageEvents.push({ page: pageIndex, cursor, ids, nextCursor: result.nextCursor });
    for (const p of result.items) fetched.push(p.id);

    cursor = result.nextCursor;
    const batch = insertBatches[pageIndex];
    if (Array.isArray(batch) && batch.length) store.push(...batch.map((p) => ({ ...p })));

    if (!cursor) break;
  }

  const finalIds = store.map((p) => p.id);
  const seen = new Set(fetched);
  const duplicateIds = fetched.filter((id, i) => fetched.indexOf(id) !== i);
  const missingIds = finalIds.filter((id) => !seen.has(id));
  return {
    strategy: 'cursor',
    ok: true,
    pages: pageEvents.length,
    fetchedCount: fetched.length,
    uniqueCount: seen.size,
    duplicateCount: duplicateIds.length,
    duplicateIds: [...new Set(duplicateIds)],
    missingIds,
    missingCount: missingIds.length,
    finalCount: finalIds.length,
    missingRate: finalIds.length ? missingIds.length / finalIds.length : 0,
    duplicateRate: fetched.length ? duplicateIds.length / fetched.length : 0,
    pageEvents,
    collectedIds: fetched,
    orderedIds: fetched,
  };
}

// 固定快照上重放两次游标遍历：验收要求两次给出同一商品集合（且顺序一致）。
export function replayCursorTwice(rows, opts = {}) {
  const a = runCursorCrawl(rows, { ...opts, insertBatches: [] });
  const b = runCursorCrawl(rows.map((p) => ({ ...p })), { ...opts, insertBatches: [] });
  const sameSequence = JSON.stringify(a.orderedIds) === JSON.stringify(b.orderedIds);
  const setA = new Set(a.orderedIds);
  const setB = new Set(b.orderedIds);
  const sameSet = setA.size === setB.size && [...setA].every((id) => setB.has(id));
  return { first: a, second: b, sameSequence, sameSet };
}

// 旧写法的「静默续抓」反例：只找第一个键大于游标的行，不检查锚点键是否存在。
// 游标键因业务字段变更/删除而消失时，它不报错，直接落在某个任意位置继续——
// 这正是题面要求消灭的行为。返回 { resumedAt, resumedIds, signal:'silent' }。
export function silentResumeByGreaterKey(rows, cursor, keyOf = productSortKey) {
  const decoded = decodePageCursor(cursor);
  const staleKey = decoded.ok ? decoded.key : cursor; // 旧版游标可能直接是键/标量
  const sorted = sortByKey(rows, keyOf);
  const start = sorted.findIndex((row) => compareSortKey(keyOf(row), staleKey) > 0);
  const idx = start < 0 ? sorted.length : start;
  return {
    signal: 'silent',
    staleKey,
    resumedIndex: idx,
    resumedIds: sorted.slice(idx, idx + 20).map((p) => p.id),
    anchorExists: sorted.some((row) => compareSortKey(keyOf(row), staleKey) === 0),
  };
}

// 集合误差（相对真值）：遗漏 + 重复占真值的比例，用于「误差不超过两成」门。
export function traversalErrorRate(result) {
  const truth = result.finalCount || 1;
  return (result.missingCount + result.duplicateCount) / truth;
}
