
// 中间件链：顺序执行、错误可被捕获、响应发出后停止
export function createChain() {
  const fns = [];
  const use = (fn) => { fns.push(fn); return api; };
  const handle = async (ctx) => {
    let i = 0;
    const next = async () => {
      if (i >= fns.length) return;
      const fn = fns[i++];
      await fn(ctx, next);
    };
    try {
      await next();
    } catch (err) {
      ctx.error = err;
      if (!ctx.res.sent) {
        ctx.res.status = err.status || 500;
        ctx.res.sent = true;
      }
    }
    return ctx.res;
  };
  const api = { use, handle };
  return api;
}

export function json(ctx, status, body) {
  ctx.res.status = status;
  ctx.res.body = body;
  ctx.res.sent = true;
}

// 只在响应未发出时继续，避免重复写
export async function untilSent(ctx, next) {
  if (ctx.res.sent) return;
  await next();
}
