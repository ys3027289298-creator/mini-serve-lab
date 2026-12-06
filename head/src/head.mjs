
// HEAD 请求语义：返回头不返回体、与 GET 一致、长度保留
export function respond(method, getResult) {
  if (String(method).toUpperCase() !== "HEAD") return { body: getResult.body, ...getResult };
  // HEAD 的头要和 GET 完全一致，包括内容长度，只是没有体
  return { status: getResult.status, headers: getResult.headers, body: "" };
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
