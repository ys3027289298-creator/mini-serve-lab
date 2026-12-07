
// 存证：摘要、时间戳、链式、校验
export function digest(payload) {
  let h = 2166136261;
  for (const c of JSON.stringify(payload)) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// 链式：每条记录带上前一条的摘要，改一条后面全断
export function append(chain, payload, at) {
  const prev = chain.length ? chain[chain.length - 1].hash : "0".repeat(8);
  const hash = digest({ prev, payload, at });
  return { chain: [...chain, { prev, payload, at, hash }], hash };
}

// 校验：从头重算，任何一处对不上就定位到序号
export function verify(chain) {
  let prev = "0".repeat(8);
  for (let i = 0; i < chain.length; i++) {
    const e = chain[i];
    if (e.prev !== prev) return { ok: false, at: i + 1, reason: "prev_mismatch" };
    if (digest({ prev, payload: e.payload, at: e.at }) !== e.hash) {
      return { ok: false, at: i + 1, reason: "hash_mismatch" };
    }
    prev = e.hash;
  }
  return { ok: true, count: chain.length };
}

// 时间戳：由外部传入，不由函数内部取，便于回放
export function stamp(at) {
  return { at, iso: new Date(at).toISOString() };
}
