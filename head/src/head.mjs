
// HEAD 请求语义：返回头不返回体、与 GET 一致、长度保留

// 兼容路径：GET 逻辑已经跑完时，HEAD 只把体丢掉
// 新代码优先用 handleHead 在入口短路，省掉查库、渲染、序列化
export function respond(method, getResult) {
  if (String(method).toUpperCase() !== "HEAD") return { body: getResult.body, ...getResult };
  // HEAD 的头要和 GET 完全一致，包括内容长度，只是没有体
  return { status: getResult.status, headers: getResult.headers, body: "" };
}

// 入口短路：只有 HEAD 能跳过 GET 的业务逻辑
// 调用点必须放在鉴权和参数校验之后，否则资源是否存在会被未授权请求探出来
export function canShortCircuit(method) {
  return String(method).toUpperCase() === "HEAD";
}

// 短路响应：meta 只装便宜的元数据（状态、头、字节数），不触碰业务查询
// meta.size 存在时补 content-length，让 HEAD 的头与 GET 完整响应一致
export function shortCircuit(meta) {
  const headers = { ...(meta.headers ?? {}) };
  const hasLength = Object.keys(headers).some((h) => h.toLowerCase() === "content-length");
  if (meta.size != null && !hasLength) headers["content-length"] = String(meta.size);
  return { status: meta.status ?? 200, headers, body: "" };
}

// 入口编排：guards 先跑完（鉴权、参数校验），HEAD 在此短路，其余方法走完整 GET
// guard 抛错即拒绝，短路不会越过它，因此不会泄露资源是否存在
// headMeta 只做取长度、取状态一类的便宜查询，get 才是完整的查库、渲染、序列化
export async function handleHead(method, { guards = [], headMeta, get }) {
  for (const guard of guards) {
    await guard();
  }
  if (canShortCircuit(method)) {
    return shortCircuit(await headMeta());
  }
  return get();
}

// 内容长度：即使不返回体也要给出完整长度
export function contentLength(body) {
  return Buffer.byteLength(String(body ?? ""), "utf8");
}

// 允许的方法：HEAD 自动可用，不需要单独路由
export function allow(methods) {
  const set = new Set(methods.map((m) => m.toUpperCase()));
  if (set.has("GET")) set.add("HEAD");
  return [...set].sort();
}

// 副作用：HEAD 不能触发写入
export function isSafe(method) {
  return ["GET", "HEAD", "OPTIONS"].includes(String(method).toUpperCase());
}
