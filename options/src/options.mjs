
// OPTIONS 预检：允许的来源、方法、头、凭据
export function preflight(request, config) {
  const origin = request.origin;
  const allow = config.origins ?? [];
  const matched = allow.includes("*") ? "*" : allow.find((o) => o === origin);
  if (!matched) return { ok: false, reason: "origin_not_allowed" };

  const method = String(request.method ?? "").toUpperCase();
  if (!(config.methods ?? []).map((m) => m.toUpperCase()).includes(method)) {
    return { ok: false, reason: "method_not_allowed" };
  }

  const headers = {};
  if (matched === "*" && config.credentials) {
    // 带凭据的请求不能用星号，必须回显具体来源
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-credentials"] = "true";
  } else {
    headers["access-control-allow-origin"] = matched;
  }
  headers["access-control-allow-methods"] = (config.methods ?? []).join(", ");
  headers["access-control-allow-headers"] = (config.headers ?? []).join(", ");
  // 预检结果可以缓存，缓存时长由配置定出
  headers["access-control-max-age"] = String(config.maxAge ?? 600);
  return { ok: true, headers };
}

// 实际请求：只有预检通过过的来源才在响应里回显
export function actual(request, config) {
  const allow = config.origins ?? [];
  if (!allow.includes("*") && !allow.includes(request.origin)) return {};
  if (config.credentials) {
    return {
      "access-control-allow-origin": request.origin,
      "access-control-allow-credentials": "true",
      vary: "Origin",
    };
  }
  return { "access-control-allow-origin": allow.includes("*") ? "*" : request.origin, vary: "Origin" };
}
