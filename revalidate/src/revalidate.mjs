
// 缓存重验证：校验器比较、304 判定、弱校验
export function etagMatch(ifNoneMatch, current) {
  if (!ifNoneMatch) return false;
  const list = String(ifNoneMatch).split(",").map((x) => x.trim());
  if (list.includes("*")) return true;
  // 弱校验前缀不参与比较，但强弱不同不能混用
  const strip = (v) => String(v).replace(/^W\//, "");
  return list.some((v) => strip(v) === strip(current));
}

// 时间比较：秒级精度，不能比服务端还新
export function modifiedSince(ifModifiedSince, lastModified) {
  if (!ifModifiedSince || !lastModified) return false;
  const a = Math.floor(new Date(ifModifiedSince).getTime() / 1000);
  const b = Math.floor(new Date(lastModified).getTime() / 1000);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return b <= a;
}

// 304：任一校验器命中就可以返回未修改
export function notModified(headers, validators) {
  if (etagMatch(headers["if-none-match"], validators.etag)) return { status: 304, by: "etag" };
  if (modifiedSince(headers["if-modified-since"], validators.lastModified)) {
    return { status: 304, by: "date" };
  }
  return { status: 200, by: null };
}

// 强弱：弱校验只能用于语义比较，不能用于范围请求
export function canUseRange(etag) {
  return String(etag ?? "").startsWith('W/') ? { ok: false, reason: "weak" } : { ok: true };
}

// 服务端缓存重验证：命中前确认校验器、刷新间隔与可接受陈旧窗口的公式
export {
  refreshIntervalForWindow,
  propagationDelayBound,
  validatorSnapshotFresh,
  createValidatorRefresher,
  decideValidator,
  createValidatedCache,
} from "./validated-cache.mjs";
