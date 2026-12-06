
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/gateway.mjs';

const APP_VARY = 'Accept-Language, X-Device-Type';

function homeUpstream() {
  const calls = [];
  const upstream = async (request) => {
    calls.push(request);
    const language = request.headers['accept-language'] ?? 'zh-CN';
    const device = request.headers['x-device-type'] ?? 'desktop';
    return {
      status: 200,
      headers: { Vary: APP_VARY, 'Content-Type': 'text/html; charset=utf-8' },
      body: `<html lang="${language}" class="${device}">${language}/${device}</html>`,
    };
  };
  return { upstream, calls };
}

function gwRequest(language, device, extra = {}) {
  return { url: '/', headers: { 'accept-language': language, 'x-device-type': device, ...extra } };
}

test('缺少应用声明或上游处理函数时快速报错', () => {
  assert.throws(() => createGateway({ upstream: async () => ({}) }), /appVary/);
  assert.throws(() => createGateway({ appVary: APP_VARY }), /upstream/);
  assert.throws(() => createGateway({ appVary: '*', upstream: async () => ({}) }), /Vary: \*/);
});

test('网关首次 MISS 回源，同维度第二次 HIT', async () => {
  const { upstream, calls } = homeUpstream();
  const gw = createGateway({ appVary: APP_VARY, upstream });
  const first = await gw.handle(gwRequest('zh-CN', 'desktop'));
  const second = await gw.handle(gwRequest('zh-CN', 'desktop'));
  assert.equal(first.cacheStatus, 'MISS');
  assert.equal(second.cacheStatus, 'HIT');
  assert.equal(calls.length, 1);
  assert.equal(second.body, first.body);
});

test('网关透传应用的 Vary 头', async () => {
  const { upstream } = homeUpstream();
  const gw = createGateway({ appVary: APP_VARY, upstream });
  const res = await gw.handle(gwRequest('en-US', 'mobile'));
  assert.equal(res.headers.Vary, APP_VARY);
  assert.equal(gw.appVaryHeader(), 'accept-language, x-device-type');
});

test('应用响应漏带 Vary 时网关用同一份声明补齐', async () => {
  const gw = createGateway({
    appVary: APP_VARY,
    upstream: async () => ({ status: 200, headers: { 'Content-Type': 'text/html' }, body: 'ok' }),
  });
  const res = await gw.handle(gwRequest('zh-CN', 'mobile'));
  assert.equal(res.headers.vary, 'accept-language, x-device-type');
});

test('语言和设备不同在网关缓存中互不串内容', async () => {
  const { upstream } = homeUpstream();
  const gw = createGateway({ appVary: APP_VARY, upstream });
  const zhDesktop = await gw.handle(gwRequest('zh-CN', 'desktop'));
  const enMobile = await gw.handle(gwRequest('en-US', 'mobile'));
  const zhMobile = await gw.handle(gwRequest('zh-CN', 'mobile'));
  assert.match(zhDesktop.body, /zh-CN\/desktop/);
  assert.match(enMobile.body, /en-US\/mobile/);
  assert.match(zhMobile.body, /zh-CN\/mobile/);
  assert.equal(zhDesktop.cacheStatus, 'MISS');
  assert.equal(enMobile.cacheStatus, 'MISS');
  assert.equal(zhMobile.cacheStatus, 'MISS');
  const repeatEnMobile = await gw.handle(gwRequest('en-US', 'mobile'));
  assert.equal(repeatEnMobile.cacheStatus, 'HIT');
  assert.match(repeatEnMobile.body, /en-US\/mobile/);
  assert.equal(gw.stats().loads, 3);
});

test('检出网关旧维度表与应用声明的两类漂移', () => {
  const { upstream } = homeUpstream();
  const gw = createGateway({ appVary: APP_VARY, upstream });
  const missingDevice = gw.checkDeclaration('Accept-Language');
  assert.equal(missingDevice.consistent, false);
  assert.deepEqual(missingDevice.missingAtGateway, ['x-device-type']);
  const extraUser = gw.checkDeclaration('Accept-Language, X-Device-Type, X-User-Id');
  assert.equal(extraUser.consistent, false);
  assert.deepEqual(extraUser.extraAtGateway, ['x-user-id']);
  const consistent = gw.checkDeclaration('X-Device-Type, Accept-Language');
  assert.deepEqual(consistent, { consistent: true, missingAtGateway: [], extraAtGateway: [] });
});

test('网关统计与底层维度缓存一致', async () => {
  const { upstream } = homeUpstream();
  const gw = createGateway({ appVary: APP_VARY, upstream });
  await gw.handle(gwRequest('zh-CN', 'desktop'));
  await gw.handle(gwRequest('zh-CN', 'desktop'));
  await gw.handle(gwRequest('en-US', 'desktop'));
  const s = gw.stats();
  assert.equal(s.requests, 3);
  assert.equal(s.hits, 1);
  assert.equal(s.totalKeys, 2);
  assert.equal(s.effectiveKeys, 1);
});
