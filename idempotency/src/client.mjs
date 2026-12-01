
// 下单客户端（浏览器侧逻辑的可执行模型）：
//   click()  —— 用户点「下单」那一刻生成幂等键并持久化（键只生成这一次，无时间戳）
//   submit() —— 提交/超时重发/网关重试都复用同一个键；重试策略复用本仓 retry 模块
//   restore()—— 页面刷新后从 sessionStorage 式存储恢复点击时的键
//
// 禁用按钮只挡得住「点击事件」，挡不住超时重发、网关重试、刷新重提；
// 这三条路径都走 submit/restore，而键始终是 click 时那一个。
import { retry } from '../../retry/src/retry.mjs';
import { createOrderIntent, createIntentStorage, generateIdempotencyKey } from './key.mjs';
import { ORDER_CLIENT_POLICY } from './retention.mjs';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 给一次请求套客户端超时阈值 τ：超时抛出 408（retry 模块判定可重试）。
function withTimeout(requestPromise, timeoutMs, message, sleep) {
  if (!timeoutMs || timeoutMs <= 0) return requestPromise;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(message), { status: 408, code: 'ETIMEDOUT' }));
    }, timeoutMs);
  });
  return Promise.race([requestPromise, timeoutPromise]).finally(() => clearTimeout(timer));
}

export function createOrderClient({
  transport, // { postOrder(req) -> 服务端响应 }
  storage = createIntentStorage(),
  policy = ORDER_CLIENT_POLICY,
  retrySleep,
  sleep = defaultSleep,
} = {}) {
  if (!transport || typeof transport.postOrder !== 'function') {
    throw new Error('transport.postOrder 必填');
  }
  let intent = storage.load?.() ?? null;

  return {
    // ① 生成时机：点击瞬间。返回 intent，键可被断言/持久化检查。
    click(payload = {}) {
      intent = createOrderIntent({ key: generateIdempotencyKey() });
      storage.save?.(intent);
      return intent;
    },
    currentIntent: () => intent,
    // ② 刷新后恢复（新页面/新客户端实例拿着同一个 storage）
    restore() {
      intent = storage.load?.() ?? null;
      return intent;
    },
    // ③ 提交与所有重发：绝不重新生成键
    async submit(payload = {}, opts = {}) {
      if (!intent) {
        // 没有点击上下文的程序化调用：退化为提交前建意图，但正常 UI 流程一定先 click
        intent = createOrderIntent({ key: generateIdempotencyKey() });
        storage.save?.(intent);
      }
      const key = intent.idempotencyKey;
      const timeoutMs = opts.timeoutMs ?? policy.timeoutMs;
      const retryOptions = {
        attempts: opts.attempts ?? policy.attempts,
        base: opts.base ?? policy.backoffBaseMs,
        factor: opts.factor ?? policy.factor ?? 2,
        cap: opts.cap ?? policy.cap ?? 10_000,
        jitter: opts.jitter ?? policy.jitter ?? 0,
        sleep: opts.retrySleep ?? retrySleep ?? sleep,
      };
      return retry(async () => {
        const req = { idempotencyKey: key, ...payload };
        const res = await withTimeout(
          Promise.resolve(transport.postOrder(req)),
          timeoutMs,
          `下单请求超过客户端超时阈值 ${timeoutMs}ms`,
          sleep,
        );
        return res;
      }, retryOptions);
    },
  };
}
