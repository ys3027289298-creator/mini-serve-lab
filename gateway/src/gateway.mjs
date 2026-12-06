
// 网关层：变化维度只在应用处声明一份，网关透传应用的 Vary，
// 并按同一组维度构造缓存键。网关不再维护自己的维度表，
// 避免两处声明不一致时“网关按自己的存、应用按自己的算”。
import { createVaryCache } from "../../cache/src/vary-cache.mjs";
import { declarationDrift, gatewayDimensions } from "../../vary/src/vary.mjs";

// appVary：应用响应声明的 Vary 头值，是维度的唯一来源
// upstream：async (request) => ({ status?, headers?, body })，回源到应用
export function createGateway({ appVary, upstream, ttlMs = 1000, now } = {}) {
  if (!appVary || !String(appVary).trim()) {
    throw new Error("createGateway: 必须由应用提供 Vary 声明 appVary，网关不自行声明维度");
  }
  if (typeof upstream !== "function") {
    throw new Error("createGateway: upstream 必须是处理请求的函数");
  }
  const dims = gatewayDimensions(appVary);
  const cache = createVaryCache({ vary: dims.join(", "), ttlMs, now });

  return {
    // 网关对外使用的维度声明，与应用完全一致
    appVaryHeader: () => dims.join(", "),
    cache,

    // 检查网关旧配置里自留的维度表与应用声明是否漂移
    checkDeclaration(gatewayOwnedVary) {
      return declarationDrift(dims.join(", "), gatewayOwnedVary);
    },

    async handle(request) {
      const { value: response, cached } = await cache.getWithMeta(request, () => upstream(request));
      const headers = { ...(response.headers ?? {}) };
      // 原样透传应用的 Vary；应用响应若漏带，用同一份声明补齐，保证键口径与响应头一致
      const hasVary = Object.keys(headers).some((k) => k.toLowerCase() === "vary");
      if (!hasVary) headers.vary = dims.join(", ");
      return {
        status: response.status ?? 200,
        headers,
        body: response.body,
        cacheStatus: cached ? "HIT" : "MISS",
      };
    },

    stats: () => cache.stats(),
  };
}
