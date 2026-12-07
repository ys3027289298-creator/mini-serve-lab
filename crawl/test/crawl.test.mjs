
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRobots, decide, cacheTtl, delay } from '../src/crawl.mjs';

const text = "User-agent: *\nDisallow: /admin\nAllow: /admin/public\n";
test('解析出用户代理', () => {
  assert.equal(parseRobots(text)[0].agent, '*');
});
test('解析出规则', () => {
  assert.equal(parseRobots(text)[0].rules.length, 2);
});
test('注释被去掉', () => {
  assert.equal(parseRobots('User-agent: * # x')[0].agent, '*');
});
test('无规则默认允许', () => {
  assert.equal(decide([], 'bot', '/x').allowed, true);
});
test('命中禁止规则', () => {
  assert.equal(decide(parseRobots(text), 'bot', '/admin/x').allowed, false);
});
test('更长的允许规则优先', () => {
  assert.equal(decide(parseRobots(text), 'bot', '/admin/public/a').allowed, true);
});
test('未命中规则默认允许', () => {
  assert.equal(decide(parseRobots(text), 'bot', '/home').reason, 'no_match');
});
test('成功缓存时间长', () => {
  assert.equal(cacheTtl(200), 3600000);
});
test('失败缓存时间短', () => {
  assert.equal(cacheTtl(500), 300000);
});
test('未声明延迟用默认', () => {
  assert.equal(delay(parseRobots(text), 'bot').ms, 1000);
});
