
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateIdempotencyKey,
  createOrderIntent,
  createIntentStorage,
  restoreOrderIntent,
  KEY_PREFIX,
} from '../src/key.mjs';

test('键 = 前缀 + UUID 形态，随机源可注入', () => {
  const key = generateIdempotencyKey({ rng: () => '12345678-1234-4123-8123-123456789abc' });
  assert.equal(key, `${KEY_PREFIX}12345678-1234-4123-8123-123456789abc`);
  assert.match(key, /^idem_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('默认随机键 2000 个无碰撞', () => {
  const set = new Set(Array.from({ length: 2000 }, () => generateIdempotencyKey()));
  assert.equal(set.size, 2000);
});

test('键不含时间戳：篡改系统时钟不影响键的构造', () => {
  const realNow = Date.now;
  try {
    Date.now = () => 0; // 把时钟拨到纪元
    const a = generateIdempotencyKey();
    Date.now = () => 9_999_999_999_999; // 拨到遥远未来
    const b = generateIdempotencyKey();
    assert.notEqual(a, b); // 随机性仍在
    for (const k of [a, b, ...Array.from({ length: 48 }, () => generateIdempotencyKey())]) {
      // 真实时间戳是 13 位连续十进制；UUID 各组被 '-' 隔开，末组最多 12 位
      assert.ok(!/\d{13}/.test(k), `键里出现时间戳式数字: ${k}`);
    }
  } finally {
    Date.now = realNow;
  }
});

test('确定性 rng 下，无论时钟如何键都完全一致（证明无时钟耦合）', () => {
  const rng = () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const k1 = generateIdempotencyKey({ rng });
  const realNow = Date.now;
  Date.now = () => 123;
  try {
    assert.equal(generateIdempotencyKey({ rng }), k1);
  } finally {
    Date.now = realNow;
  }
});

test('点击意图只持有键；持久化后刷新可恢复同一键', () => {
  const storage = createIntentStorage();
  const intent = createOrderIntent({
    key: generateIdempotencyKey({ rng: () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
  });
  storage.save(intent);

  // 模拟页面刷新：新的客户端实例只能看到 storage（内存意图已清空）
  const restored = restoreOrderIntent(storage);
  assert.deepEqual(restored, intent);
  assert.equal(restored.idempotencyKey, intent.idempotencyKey);
});

test('存储往返是 JSON 纯数据，可跨「页面实例」传递', () => {
  const storage = createIntentStorage();
  storage.save(createOrderIntent({ key: 'idem_cccccccc-cccc-4ccc-8ccc-cccccccccccc' }));
  const raw = storage.dump()[0][1];
  assert.equal(typeof raw, 'string');
  assert.deepEqual(JSON.parse(raw), { idempotencyKey: 'idem_cccccccc-cccc-4ccc-8ccc-cccccccccccc' });
});
