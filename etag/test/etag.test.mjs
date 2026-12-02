
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  strongEtag, weakEtag, isWeak, notModified, preconditionFailed,
  strongMatch, weakMatch, weakContentEtag, listEtag, representationEtag,
  digest, digestBytesFor,
} from '../src/etag.mjs';

test('同内容同 etag', () => {
  assert.equal(strongEtag('abc'), strongEtag('abc'));
});
test('内容变则 etag 变', () => {
  assert.notEqual(strongEtag('abc'), strongEtag('abd'));
});
test('etag 带双引号', () => {
  assert.ok(strongEtag('x').startsWith('"'));
});

test('加弱标记', () => {
  assert.ok(weakEtag('"a"').startsWith('W/'));
});
test('已弱则不重复加', () => {
  assert.equal(weakEtag('W/"a"'), 'W/"a"');
});
test('识别弱标记', () => {
  assert.equal(isWeak('W/"a"'), true);
  assert.equal(isWeak('"a"'), false);
});

test('etag 相同返回未修改', () => {
  assert.equal(notModified('"a"', '"a"'), true);
});
test('etag 不同返回已修改', () => {
  assert.equal(notModified('"a"', '"b"'), false);
});
test('弱比较能命中', () => {
  assert.equal(notModified('W/"a"', '"a"'), true);
});
test('星号匹配任意', () => {
  assert.equal(notModified('*', '"z"'), true);
});
test('多个 etag 任一命中', () => {
  assert.equal(notModified('"x", "a"', '"a"'), true);
});
test('缺头不命中', () => {
  assert.equal(notModified(null, '"a"'), false);
});

test('If-Match 一致放行', () => {
  assert.equal(preconditionFailed('"a"', '"a"'), false);
});
test('If-Match 不一致拒绝', () => {
  assert.equal(preconditionFailed('"x"', '"a"'), true);
});
test('星号不拒绝', () => {
  assert.equal(preconditionFailed('*', '"a"'), false);
});
test('缺头不拒绝', () => {
  assert.equal(preconditionFailed(null, '"a"'), false);
});

// ---- 内容摘要标记 ----
test('同一内容重算两次 etag 相同（对象键序无关）', () => {
  assert.equal(
    strongEtag({ a: 1, b: [2, 3] }),
    strongEtag({ b: [2, 3], a: 1 }),
  );
});
test('内容摘要与时间无关：同一内容不同时刻得同一标记', () => {
  const a = strongEtag('payload');
  const b = strongEtag('payload');
  assert.equal(a, b);
  assert.match(a, /^"[0-9a-f]{32}"$/); // 128 位截断
});
test('同一秒内两次修改的标记不同', () => {
  assert.notEqual(strongEtag('v1'), strongEtag('v2'));
});
test('列表总数变化时标记变化（不能只哈希 items）', () => {
  const items = [{ id: 1 }, { id: 2 }];
  const before = listEtag(items, { total: 2, next: null, limit: 10 });
  const after = listEtag(items, { total: 3, next: 10, limit: 10 });
  assert.notEqual(before, after);
});
test('列表分页信息变化时标记变化', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: i + 1 }));
  assert.notEqual(
    listEtag(items, { total: 25, next: 10, offset: 0, limit: 10 }),
    listEtag(items, { total: 25, next: 20, offset: 10, limit: 10 }),
  );
});
test('items 与元数据都不变时标记相同', () => {
  const items = [{ id: 1 }];
  assert.equal(listEtag(items, { total: 1 }), listEtag(items, { total: 1 }));
});
test('representationEtag 默认覆盖整个表示', () => {
  assert.notEqual(
    representationEtag({ items: [{ id: 1 }], total: 1 }),
    representationEtag({ items: [{ id: 1 }], total: 2 }),
  );
});
test('摘要长度按碰撞概率选：1e6 个表示约 9 字节', () => {
  assert.equal(digestBytesFor(1e6), 9);
  assert.ok(digestBytesFor(1e9) > digestBytesFor(1e6));
  assert.ok(digestBytesFor(1e6) <= 32);
});
test('摘要长度非法抛错', () => {
  assert.throws(() => digest('x', { bytes: 0 }), RangeError);
  assert.throws(() => digest('x', { bytes: 64 }), RangeError);
});

// ---- 强/弱比较 ----
test('强比较拒绝弱标记', () => {
  assert.equal(strongMatch('W/"a"', '"a"'), false);
  assert.equal(strongMatch('"a"', '"b"'), false);
});
test('弱比较忽略 W/ 前缀', () => {
  assert.equal(weakMatch('W/"a"', '"a"'), true);
});
test('If-Match 对弱标记返回失败（HTTP 强比较）', () => {
  assert.equal(preconditionFailed('W/"a"', '"a"'), true);
});
test('弱内容标记对格式差异命中', () => {
  // 强标记按原样哈希，弱标记先规范化再哈希，因此格式差异不会让弱标记变化
  const etb = weakContentEtag('{"a": 1}');
  const etc = weakContentEtag('{ "a": 1 }\n');
  assert.ok(isWeak(etb));
  assert.equal(notModified(etb, etc), true);
});

// ---- 强/弱校验的命中率与正确性 ----
import { compareValidators, chooseValidator, collisionProbability } from '../src/metrics.mjs';

test('生日界：32 位摘要下约 3.2 万个表示碰撞概率才到 0.11', () => {
  // 32 位只有约 65% 的碰撞概率已在 10 万级就达到，说明短摘要不能随便用
  const p = collisionProbability(32, 31564);
  assert.ok(p > 0.10 && p < 0.12, `p=${p}`);
  assert.equal(collisionProbability(32, 1e6), 1); // 百万级必然碰撞
  assert.ok(collisionProbability(128, 1e6) < 1e-20);
});
test('强/弱校验各算命中率与正确性', () => {
  const s = compareValidators([
    { kind: 'same' },
    { kind: 'same' },
    { kind: 'cosmetic' },
    { kind: 'visible' },
    { kind: 'visible', visibleCollapsing: true },
  ]);
  // 强：只在字节一致时命中 2/5，但绝不返回过期内容
  assert.equal(s.strong.hitRate, 2 / 5);
  assert.equal(s.strong.correctness, 1);
  // 弱：多命中 cosmetic 与误命中 collapsing 的 visible，4/5，
  // 但其中一次返回了过期内容
  assert.equal(s.weak.hitRate, 4 / 5);
  assert.equal(s.weak.staleServed, 1);
  assert.equal(s.weak.correctness, 4 / 5);
});
test('正确性优先：存在误命中时选强校验', () => {
  const s = compareValidators([
    { kind: 'same' }, { kind: 'cosmetic' }, { kind: 'visible', visibleCollapsing: true },
  ]);
  assert.equal(chooseValidator(s), 'strong');
});
test('没有误命中时选命中率更高的弱校验', () => {
  const s = compareValidators([{ kind: 'same' }, { kind: 'cosmetic' }]);
  assert.equal(s.weak.staleServed, 0);
  assert.equal(s.weak.hitRate, 1);
  assert.equal(chooseValidator(s), 'weak');
});
