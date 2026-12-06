
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parse,
  merge,
  matches,
  missing,
  readHeader,
  dimensionValue,
  normalizeDims,
  formatVary,
  buildCacheKey,
  auditDimensions,
  contentDimensions,
  headerChangesContent,
  evaluateDimensionChange,
  declarationDrift,
  gatewayDimensions,
} from '../src/vary.mjs';

test('解析逗号分隔', () => {
  assert.deepEqual(parse('Accept, User-Agent'), ['accept', 'user-agent']);
});
test('星号单独返回', () => {
  assert.deepEqual(parse('*'), ['*']);
});
test('空头返回空', () => {
  assert.deepEqual(parse(''), []);
});
test('合并去重', () => {
  assert.equal(merge('accept', 'accept, user-agent'), 'accept, user-agent');
});
test('合并后排序', () => {
  assert.equal(merge('user-agent', 'accept'), 'accept, user-agent');
});
test('任一方星号则整体星号', () => {
  assert.equal(merge('*', 'accept'), '*');
});
test('维度相同可共用', () => {
  assert.equal(matches('accept', { accept: 'json' }, { accept: 'json' }), true);
});
test('维度不同不能共用', () => {
  assert.equal(matches('accept', { accept: 'json' }, { accept: 'xml' }), false);
});
test('未声明的维度不影响', () => {
  assert.equal(matches('accept', { accept: 'json', 'user-agent': 'a' }, { accept: 'json', 'user-agent': 'b' }), true);
});
test('星号永不匹配', () => {
  assert.equal(matches('*', {}, {}), false);
});
test('缺失的维度被指出', () => {
  assert.deepEqual(missing('accept', ['accept', 'user-agent']), ['user-agent']);
});
test('星号不报缺失', () => {
  assert.deepEqual(missing('*', ['accept']), []);
});

test('读取请求头大小写不敏感', () => {
  assert.equal(readHeader({ 'Accept-Language': 'en-US' }, 'accept-language'), 'en-US');
  assert.equal(readHeader({ 'accept-language': 'zh-CN' }, 'Accept-Language'), 'zh-CN');
  assert.equal(readHeader({}, 'x-device-type'), undefined);
});

test('读取请求头支持 Headers 风格 get', () => {
  const headers = { get: (name) => (name.toLowerCase() === 'x-device-type' ? 'mobile' : null) };
  assert.equal(readHeader(headers, 'X-Device-Type'), 'mobile');
});

test('维度取值去空白且缺失为空串', () => {
  assert.equal(dimensionValue({ 'Accept-Language': '  en-US ' }, 'accept-language'), 'en-US');
  assert.equal(dimensionValue({}, 'accept-language'), '');
});

test('规范化维度去重排序', () => {
  assert.deepEqual(normalizeDims('X-Device-Type, accept-language, Accept-Language'), [
    'accept-language',
    'x-device-type',
  ]);
  assert.deepEqual(normalizeDims(['Accept-Language', 'x-device-type']), ['accept-language', 'x-device-type']);
});

test('formatVary 输出规范声明值', () => {
  assert.equal(formatVary('X-Device-Type, Accept-Language'), 'accept-language, x-device-type');
  assert.equal(formatVary('*'), '*');
});

test('缓存键覆盖地址与全部维度头取值', () => {
  const key = buildCacheKey('/', {
    'Accept-Language': 'zh-CN',
    'X-Device-Type': 'desktop',
  }, 'Accept-Language, X-Device-Type');
  assert.match(key, /^\/::vary::/);
  assert.match(key, /accept-language=zh-CN/);
  assert.match(key, /x-device-type=desktop/);
});

test('语言或设备不同则缓存键不同', () => {
  const vary = 'accept-language, x-device-type';
  const zhDesktop = buildCacheKey('/', { 'accept-language': 'zh-CN', 'x-device-type': 'desktop' }, vary);
  const enMobile = buildCacheKey('/', { 'accept-language': 'en-US', 'x-device-type': 'mobile' }, vary);
  const zhMobile = buildCacheKey('/', { 'accept-language': 'zh-CN', 'x-device-type': 'mobile' }, vary);
  assert.notEqual(zhDesktop, enMobile);
  assert.notEqual(zhDesktop, zhMobile);
  assert.equal(
    buildCacheKey('/', { 'accept-language': 'zh-CN', 'x-device-type': 'desktop' }, vary),
    zhDesktop,
  );
});

test('缓存键按小写头名取大写写法的请求头', () => {
  const key = buildCacheKey('/', { 'Accept-Language': 'en-US' }, 'accept-language');
  assert.equal(key, '/::vary::accept-language=en-US');
});

test('维度值做编码避免分隔符冲突', () => {
  const key = buildCacheKey('/', { 'accept-language': 'en-US,en;q=0.9' }, 'accept-language');
  assert.match(key, /accept-language=en-US%2Cen%3Bq%3D0\.9/);
});

test('无维度时缓存键退化为地址', () => {
  assert.equal(buildCacheKey('/', { 'x-user-id': 'u1' }, ''), '/');
  assert.equal(buildCacheKey('/home?a=1', {}, []), '/home?a=1');
});

test('星号维度不能构造共享缓存键', () => {
  assert.throws(() => buildCacheKey('/', {}, '*'), /Vary: \*/);
});

test('维度审计：语言和设备改变内容，用户标识不改变', () => {
  // 首页是公共内容：渲染结果只由语言和设备决定，用户标识不进入页面
  const render = (name, value) => {
    const language = name === 'accept-language' ? value : 'zh-CN';
    const device = name === 'x-device-type' ? value : 'desktop';
    return `lang=${language} device=${device}`;
  };
  const audit = auditDimensions(
    ['Accept-Language', 'X-Device-Type', 'X-User-Id'],
    render,
    {
      'accept-language': ['zh-CN', 'en-US'],
      'x-device-type': ['mobile', 'desktop'],
      'x-user-id': ['u-1', 'u-2', 'u-3'],
    },
  );
  assert.deepEqual(audit.map((d) => [d.header, d.changesContent]), [
    ['accept-language', true],
    ['x-device-type', true],
    ['x-user-id', false],
  ]);
  assert.deepEqual(contentDimensions(audit), ['accept-language', 'x-device-type']);
  assert.equal(headerChangesContent(render, 'x-user-id', ['u-1', 'u-2']), false);
  assert.equal(headerChangesContent(render, 'accept-language', ['zh-CN', 'en-US']), true);
});

test('命中率降幅超过两成触发复查，边界严格大于', () => {
  assert.equal(evaluateDimensionChange({ baselineRatio: 0.9, currentRatio: 0.6 }).reviewRequired, true);
  // 0.5 - 0.3 在浮点下恰好等于 0.2：正好两成不触发，规则是“超过”
  const boundary = evaluateDimensionChange({ baselineRatio: 0.5, currentRatio: 0.3 });
  assert.equal(boundary.drop, 0.2);
  assert.equal(boundary.reviewRequired, false);
  // 小数相减的浮点噪声落在容差内，按边界处理
  const noise = evaluateDimensionChange({ baselineRatio: 0.9, currentRatio: 0.7 });
  assert.ok(Math.abs(noise.drop - 0.2) < 1e-12);
  assert.equal(noise.reviewRequired, false);
  // 降幅约 0.21，超过两成
  assert.equal(evaluateDimensionChange({ baselineRatio: 0.9, currentRatio: 0.69 }).reviewRequired, true);
  assert.equal(evaluateDimensionChange({ baselineRatio: 0.5, currentRatio: 0.5 }).reviewRequired, false);
  // 命中率回升不属于下降
  assert.equal(evaluateDimensionChange({ baselineRatio: 0.2, currentRatio: 0.5 }).reviewRequired, false);
});

test('声明漂移：网关缺应用的设备维度', () => {
  const drift = declarationDrift('Accept-Language, X-Device-Type', 'Accept-Language');
  assert.equal(drift.consistent, false);
  assert.deepEqual(drift.missingAtGateway, ['x-device-type']);
  assert.deepEqual(drift.extraAtGateway, []);
});

test('声明漂移：网关私自加入用户标识维度', () => {
  const drift = declarationDrift('Accept-Language', 'Accept-Language, X-User-Id');
  assert.equal(drift.consistent, false);
  assert.deepEqual(drift.missingAtGateway, []);
  assert.deepEqual(drift.extraAtGateway, ['x-user-id']);
});

test('两处声明一致时无漂移', () => {
  assert.deepEqual(
    declarationDrift('accept-language, x-device-type', 'X-Device-Type, Accept-Language'),
    { consistent: true, missingAtGateway: [], extraAtGateway: [] },
  );
});

test('网关透传采用应用声明', () => {
  assert.deepEqual(gatewayDimensions('Accept-Language, X-Device-Type'), [
    'accept-language',
    'x-device-type',
  ]);
  assert.throws(() => gatewayDimensions('*'), /Vary: \*/);
});
