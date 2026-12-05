
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAccept, negotiate, resolveType, defineModel, project,
  renderJson, renderXml, serialize, fieldsOfJson, fieldsOfXml,
  cacheKey, cacheKeyParts, createVariantCache, createProxy,
  effectiveDefault, defaultConflict, audit, createApp,
} from '../src/representation.mjs';

// ---------- 协商：按声明顺序，最先命中 ----------

test('解析 Accept 按 q 排序', () => {
  assert.deepEqual(parseAccept('a/b;q=0.2, c/d;q=0.9').map((x) => x.type), ['c/d', 'a/b']);
});
test('同权重保持声明顺序（重放稳定）', () => {
  const a = parseAccept('application/xml, application/json');
  assert.deepEqual(a.map((x) => x.type), ['application/xml', 'application/json']);
  assert.deepEqual(parseAccept('application/xml, application/json'), a);
});
test('两端各自拿到自己声明的类型', () => {
  const offered = ['application/json', 'application/xml'];
  const web = resolveType({ accept: 'application/json' }, { offered });
  const mobile = resolveType({ accept: 'application/xml' }, { offered });
  assert.equal(web.type, 'application/json');
  assert.equal(mobile.type, 'application/xml');
  assert.equal(web.explicit, true);
  assert.equal(mobile.explicit, true);
});
test('q 高的先命中，不按服务端名单顺序', () => {
  // 服务端名单把 json 放前面，但客户端 xml 权重更高，应给 xml
  const r = resolveType({ accept: 'application/json;q=0.1, application/xml;q=0.9' }, { offered: ['application/json', 'application/xml'] });
  assert.equal(r.type, 'application/xml');
});
test('类型通配命中名单里第一个', () => {
  const r = resolveType({ accept: 'text/*' }, { offered: ['application/json', 'text/html', 'text/plain'] });
  assert.equal(r.type, 'text/html');
});
test('全通配取名单第一个', () => {
  const r = resolveType({ accept: '*/*' }, { offered: ['application/json', 'application/xml'] });
  assert.equal(r.type, 'application/json');
});
test('q=0 的声明被跳过，继续找下一个', () => {
  const r = resolveType({ accept: 'application/json;q=0, application/xml' }, { offered: ['application/json', 'application/xml'] });
  assert.equal(r.type, 'application/xml');
});
test('全部 q=0 视为拒绝，不退回默认', () => {
  const r = resolveType({ accept: 'application/json;q=0' }, { offered: ['application/json', 'application/xml'] });
  assert.equal(r.type, null);
  assert.equal(r.rejected, true);
});
test('无 Accept 头用应用默认，且标记非显式', () => {
  const r = resolveType({}, { offered: ['application/xml', 'application/json'], defaultType: 'application/json' });
  assert.equal(r.type, 'application/json');
  assert.equal(r.explicit, false);
});
test('声明了但都不接受：严格模式拒绝', () => {
  const r = resolveType({ accept: 'image/png' }, { offered: ['application/json'] });
  assert.equal(r.type, null);
  assert.equal(r.rejected, true);
});
test('声明了但都不接受：显式回退到默认', () => {
  const r = resolveType({ accept: 'image/png' }, { offered: ['application/json', 'application/xml'], onNoMatch: 'fallback' });
  assert.equal(r.type, 'application/json');
  assert.equal(r.fallback, true);
});
test('非法 onNoMatch 直接报错', () => {
  assert.throws(() => resolveType({}, { offered: ['a/b'], onNoMatch: 'json' }), /onNoMatch/);
});
test('带参数的类型按基础类型比', () => {
  const r = resolveType({ Accept: 'application/json; charset=utf-8' }, { offered: ['application/json'] });
  assert.equal(r.type, 'application/json');
});

// ---------- 序列化：字段只有一个来源 ----------

const model = defineModel(['id', 'name', 'email']);
const row = { id: 7, name: 'Ada <A>', email: 'ada@x.io' };

test('JSON 渲染只含模型字段', () => {
  const out = renderJson(model, { ...row, secret: 'x' });
  assert.deepEqual(Object.keys(JSON.parse(out)), ['id', 'name', 'email']);
});
test('XML 渲染只含模型字段，且与 JSON 完全相同', () => {
  const out = renderXml(model, { ...row, secret: 'x' });
  assert.deepEqual(fieldsOfXml(out), ['id', 'name', 'email']);
  assert.deepEqual(fieldsOfXml(out), fieldsOfJson(renderJson(model, row)));
});
test('两套输出字段一致（防再次只改一边）', () => {
  for (const type of ['application/json', 'application/xml']) {
    const s = serialize(model, type, row);
    const names = type.endsWith('json') ? fieldsOfJson(s) : fieldsOfXml(s);
    assert.deepEqual(names, ['id', 'name', 'email']);
  }
});
test('模型加字段，两种输出同步多字段', () => {
  const m2 = defineModel(['id', 'name', 'email', 'phone']);
  const j = fieldsOfJson(serialize(m2, 'application/json', row));
  const x = fieldsOfXml(serialize(m2, 'application/xml', row));
  assert.deepEqual(j, ['id', 'name', 'email', 'phone']);
  assert.deepEqual(x, j);
});
test('字段缺失补 null 而不是消失', () => {
  const j = JSON.parse(renderJson(model, { id: 1 }));
  assert.deepEqual(j, { id: 1, name: null, email: null });
  assert.ok(renderXml(model, { id: 1 }).includes('<name></name>'));
});
test('XML 转义特殊字符', () => {
  const out = renderXml(model, row);
  assert.ok(out.includes('Ada &lt;A&gt;'));
  assert.ok(!out.includes('<A>'));
});
test('未知类型不渲染', () => {
  assert.equal(serialize(model, 'image/png', row), null);
});
test('模型不读数据自身的字段清单', () => {
  assert.deepEqual(Object.keys(project(model, { z: 1 })), ['id', 'name', 'email']);
});

// ---------- 缓存键：地址 + 内容类型 ----------

test('两种可协商类型时键含类型', () => {
  assert.deepEqual(cacheKeyParts('/u/1', 'application/json', ['application/json', 'application/xml']), ['/u/1', 'application/json']);
});
test('只有一种类型时键就是地址', () => {
  assert.deepEqual(cacheKeyParts('/u/1', 'application/json', ['application/json']), ['/u/1']);
});
test('两端同地址不同键', () => {
  const offered = ['application/json', 'application/xml'];
  assert.notEqual(cacheKey('/u/1', 'application/json', offered), cacheKey('/u/1', 'application/xml', offered));
});
test('变体缓存不串类型', async () => {
  const c = createVariantCache();
  await c.get('/u/1', 'application/json', async () => 'JSON');
  const xml = await c.get('/u/1', 'application/xml', async () => 'XML');
  assert.equal(xml, 'XML');
  assert.equal(await c.get('/u/1', 'application/json', async () => 'X'), 'JSON');
});
test('同键重放命中缓存且结果相同', async () => {
  const c = createVariantCache();
  let calls = 0;
  const load = async () => { calls++; return calls; };
  const a = await c.get('/u/1', 'application/json', load);
  const b = await c.get('/u/1', 'application/json', load);
  assert.equal(a, b);
  assert.equal(calls, 1);
});
test('同类型并发只加载一次', async () => {
  let calls = 0;
  const c = createVariantCache();
  await Promise.all([c.get('/u', 'application/json', async () => { calls++; return 1; })]);
  await Promise.all([c.get('/u', 'application/json', async () => { calls++; return 2; })]);
  assert.equal(calls, 1);
});
test('失效清掉该地址所有变体', async () => {
  const c = createVariantCache();
  c.set('/u', 'application/json', 'J');
  c.set('/u', 'application/xml', 'X');
  c.invalidate('/u');
  assert.equal(c.typesFor('/u').length, 0);
});
test('单类型失效不影响其他变体', () => {
  const c = createVariantCache();
  c.set('/u', 'application/json', 'J');
  c.set('/u', 'application/xml', 'X');
  c.invalidateType('/u', 'application/json');
  assert.deepEqual(c.typesFor('/u'), ['application/xml']);
});

// ---------- 代理：默认值只在一处 ----------

test('代理透传 Accept，不注入默认', () => {
  const headers = { 'Accept': 'application/xml', 'X-Other': '1' };
  const p = createProxy();
  const f = p.forward(headers);
  assert.equal(f.accept, 'application/xml');
  assert.equal(f['x-other'], undefined);
});
test('未声明类型的请求经代理后仍无声明', () => {
  const f = createProxy({ legacyDefaultType: 'application/json' }).forward({ host: 'h' });
  assert.equal(f.accept, undefined);
});
test('代理默认与应用默认不一致可被识别', () => {
  assert.equal(defaultConflict({ defaultType: 'application/xml' }, { legacyDefaultType: 'application/json' }), true);
});
test('代理没配旧默认则无冲突', () => {
  assert.equal(defaultConflict({ defaultType: 'application/xml' }, createProxy()), false);
});
test('生效默认只看应用', () => {
  assert.equal(effectiveDefault({ defaultType: 'application/xml' }), 'application/xml');
});

// ---------- 三个数 + 端到端 ----------

test('三个数在预期范围：键 2 维、字段来源 1 处、默认定义 1 处', () => {
  const app = createApp({ model: ['id', 'name'] });
  const a = audit(app, createProxy(), '/u/1');
  assert.equal(a.keyDimensions, 2);
  assert.equal(a.fieldSources, 1);
  assert.equal(a.defaultSites, 1);
});
test('旧代理配默认时默认定义点变成 2（审计能报警）', () => {
  const app = createApp({ model: ['id'], defaultType: 'application/xml' });
  const a = audit(app, createProxy({ legacyDefaultType: 'application/json' }), '/u');
  assert.equal(a.defaultSites, 2);
});
test('端到端：网页 JSON、移动 XML、字段齐全', () => {
  const app = createApp({ model: ['id', 'name', 'email'] });
  const web = app.plan('/u/1', { accept: 'application/json' });
  const mob = app.plan('/u/1', { accept: 'application/xml' });
  assert.equal(web.type, 'application/json');
  assert.equal(mob.type, 'application/xml');
  assert.notEqual(web.key, mob.key);
  assert.deepEqual(fieldsOfXml(app.serialize(mob.type, row)), ['id', 'name', 'email']);
  assert.deepEqual(fieldsOfJson(app.serialize(web.type, row)), ['id', 'name', 'email']);
});
test('同一串请求重放两次，类型与键都一样', () => {
  const app = createApp({ model: ['id'] });
  const req = { accept: 'application/xml, application/json;q=0.5' };
  const a = app.plan('/u/1', req);
  const b = app.plan('/u/1', req);
  assert.deepEqual([a.type, a.key], [b.type, b.key]);
});
test('单类型应用键只有地址一维', () => {
  const app = createApp({ model: ['id'], offered: ['application/json'] });
  assert.equal(app.plan('/u', {}).parts.length, 1);
  assert.equal(audit(app, createProxy(), '/u').keyDimensions, 1);
});
test('createApp 校验默认在名单里', () => {
  assert.throws(() => createApp({ model: ['id'], offered: ['application/json'], defaultType: 'application/xml' }), /defaultType/);
});
