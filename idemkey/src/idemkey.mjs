
// 幂等键：生成、占位、释放、窗口
export function build(userId, resource, at, windowMs) {
  const slot = Math.floor(at / windowMs);
  return `${userId}:${resource}:${slot}`;
}

// 占位：占到了才算第一次，占不到说明重复
export function occupy(store, key) {
  if (store.has(key)) return { ok: false, result: store.get(key) };
  store.set(key, null);
  return { ok: true };
}

// 写入：第一次的结果要存回去，后来的直接返回它
export function settle(store, key, result) {
  if (!store.has(key)) return { ok: false, reason: "not_occupied" };
  store.set(key, result);
  return { ok: true };
}

// 窗口：键的有效期要比窗口长一点，否则跨窗口的重复拦不住
export function ttl(windowMs, skewMs = 5000) {
  return windowMs + skewMs;
}
