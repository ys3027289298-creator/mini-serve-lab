import crypto from 'node:crypto';

// 请求签名：链路式签头、字段选择、跳过规则
export function signHeaders(headers, { include = ['host', 'content-type', 'date'] } = {}) {
  // 头名在 HTTP 里是大小写不敏感的，先归一化再取值，
  // 否则传进来的 Host 会因为查不到 host 而被忽略。
  const lower = {};
  for (const [k, v] of Object.entries(headers ?? {})) lower[String(k).toLowerCase()] = v;
  const lines = include
    .map((k) => [k.toLowerCase(), lower[k.toLowerCase()]])
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${String(v).trim()}`);
  return lines.join('\n');
}

// 帧：多个签名值用逗号分隔，按注册顺序验证，任一通过即可
export function splitSigs(header) {
  return String(header ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

// 跳过：有些头会被中间层改写，参与签名会因为改写而验不过
export function shouldSkip(name, { skip = ['connection', 'x-forwarded-for'] } = {}) {
  return skip.includes(String(name).toLowerCase());
}

// 覆盖检查：签名里没包含的头，中间层可以随便改，要确保关键头都签了
export function coverage(signed, required = ['host', 'date']) {
  const s = new Set(signed.map((x) => x.toLowerCase()));
  const missing = required.filter((r) => !s.has(r));
  return { complete: missing.length === 0, missing };
}

// 长度：签名头本身不能太长，否则某些代理会拒绝
export function tooLong(value, { max = 4096 } = {}) {
  return String(value ?? '').length > max;
}

// ============================================================
// CDN 安全的请求签名 sigv2
//
// 事故根因：v1 把 host、content-type、date 拼进签名原文，而 CDN
// 回源时会把 Host 改写成源站主机、规范化 Content-Type 参数，压缩
// 之后还可能补 Content-Encoding 之类的声明。签名对原文逐字节校验，
// 中间层一改，HMAC 就对不上；直连没有这层改写，所以一切正常。
//
// 原则（题面公式）：可签的字段集合 = 客户端与服务端看到的一致字段
// 集合。会被中间层改写的字段不签，除非双方事先约定同一套改写后的
// 规范化规则。host、content-type 因此移出签名；保留下来的是：
//   1. 请求体内容摘要（CDN 的压缩是传输层，源站解压后字节不变）
//   2. 签名日期（端到端透传，定新鲜度窗口）
//   3. 一次性随机串 nonce（自定义头，CDN 原样透传，防截获重放）
// 另外签名原文第一行固定绑定「方法 + 请求目标」，堵住「只签请求体、
// 中间层改写路径后签名仍然能过」的反例。
// ============================================================

export const SIG_VERSION = 'sigv2';

// 三个落地结论之一：最终可签的声明字段数（signature 头自身不算）。
// 签名原文还绑定请求行（方法 + 目标），那是请求行不是头部字段。
export const SIGNED_FIELDS = Object.freeze([
  { header: 'x-content-digest', what: '请求体 SHA-256 摘要' },
  { header: 'x-sign-date', what: '签名日期，Unix 秒' },
  { header: 'x-sign-nonce', what: '一次性随机串' },
]);
export const SIGNABLE_FIELD_COUNT = SIGNED_FIELDS.length; // 3

// 三个落地结论之二：nonce 的保留窗口（秒），同时也是日期新鲜度窗口。
// 取值依据题面给的约束「有效期由请求可能的最大延迟定出」：
// 公网 + CDN 回源最坏链路延迟（含一次重试）按约 60 秒估，客户端与
// 服务端时钟偏差按约 60 秒估，再留余量，取业界签名常用整值 300 秒
// （5 分钟）。太短会把正常慢请求误判成过期，太长则 nonce 表占内存。
export const SIGN_WINDOW_SECONDS = 300;

// nonce 熵：16 字节随机 = 128 bit，常规 QPS 下碰撞可忽略。
export const NONCE_BYTES = 16;

// 三个落地结论之三：重放判定阈值。同一个 nonce 第 1 次出现登记放行，
// 窗口内第 2 次出现（occurrences 达到 2）即判定重放。
export const REPLAY_DUPLICATE_AT = 2;

export const SIG_HEADERS = Object.freeze({
  digest: 'x-content-digest',
  date: 'x-sign-date',
  nonce: 'x-sign-nonce',
  signature: 'x-signature',
});

function headerMap(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data ?? '').digest('hex');
}

// 内容摘要头：算法前缀 + 十六进制摘要。摘要压在源站应用最终读到的
// 请求体上；传输层压缩/编码由框架解压，不影响摘要。
export function digestBody(body) {
  return `sha256=${sha256Hex(body)}`;
}

export function newNonce(bytes = NONCE_BYTES) {
  return crypto.randomBytes(bytes).toString('hex');
}

// 规范化签名原文：固定四行、固定顺序，任何一行缺失都直接抛错，
// 不允许「缺字段就跳过」式地拼出一个更短的原文。
export function buildCanonical({ method = 'GET', target = '/', digest, date, nonce } = {}) {
  if (!digest || date === undefined || date === null || date === '' || !nonce) {
    throw new Error('buildCanonical 缺少 digest/date/nonce');
  }
  return [
    `${String(method).toUpperCase()} ${target}`,
    `${SIG_HEADERS.digest}: ${digest}`,
    `${SIG_HEADERS.date}: ${date}`,
    `${SIG_HEADERS.nonce}: ${nonce}`,
  ].join('\n');
}

export function hmacSign(canonical, secret) {
  return crypto.createHmac('sha256', String(secret)).update(canonical, 'utf8').digest('base64url');
}

// 定长不同的字符串不能直接喂 timingSafeEqual（长度不一致会抛），先比长度。
function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const SIGNATURE_VALUE_RE = /^hmac-sha256=([A-Za-z0-9_-]+)$/;

// 客户端侧签名。返回 headers（要随请求发出）、canonical（签名原文）、
// signature，以及归一化后的 date/nonce/digest，方便测试与日志核对。
export function signRequest(request, options = {}) {
  const secret = options.secret;
  if (!secret) throw new Error('signRequest 需要传入 secret');
  const nowSec = options.now ?? Math.floor(Date.now() / 1000);
  const method = String(request?.method ?? 'GET').toUpperCase();
  const target = request?.target ?? request?.path ?? '/';
  const body = request?.body ?? '';
  const date = request?.date ?? options.date ?? nowSec;
  const nonce = request?.nonce ?? options.nonce ?? newNonce();
  const digest = digestBody(body);
  const canonical = buildCanonical({ method, target, digest, date, nonce });
  const signature = hmacSign(canonical, secret);
  return {
    method,
    target,
    date: Number(date),
    nonce,
    digest,
    canonical,
    signature,
    headers: {
      [SIG_HEADERS.digest]: digest,
      [SIG_HEADERS.date]: String(date),
      [SIG_HEADERS.nonce]: nonce,
      [SIG_HEADERS.signature]: `hmac-sha256=${signature}`,
    },
  };
}

// 把签好的头合并进请求对象，得到「线上要发的那份请求」。
export function withSignatureHeaders(request, signed) {
  return { ...request, headers: { ...(request.headers ?? {}), ...signed.headers } };
}

// 服务端侧验签：只做字段完整性、日期新鲜度、摘要与 HMAC 校验，
// 不碰任何共享状态。同一个请求、同一个 now，调用任意次结果都深相等
// ——题面「同一份请求重放两次要给同样的验证结果」由这个纯函数保证。
// 重放去重是 ReplayGuard 的有状态职责，不要塞进这里。
export function verifySignature(request, options = {}) {
  const secret = options.secret;
  if (!secret) throw new Error('verifySignature 需要传入 secret');
  const windowSeconds = options.windowSeconds ?? SIGN_WINDOW_SECONDS;
  const nowSec = options.now ?? Math.floor(Date.now() / 1000);
  const h = headerMap(request?.headers);
  const method = String(request?.method ?? 'GET').toUpperCase();
  const target = request?.target ?? request?.path ?? '/';
  const body = request?.body ?? '';

  const fail = (code, extra = {}) => ({ ok: false, code, signatureOk: false, fresh: false, ...extra });

  const sigHeader = h[SIG_HEADERS.signature];
  const digestHeader = h[SIG_HEADERS.digest];
  const dateRaw = h[SIG_HEADERS.date];
  const nonce = h[SIG_HEADERS.nonce];

  if (!sigHeader || !digestHeader || dateRaw === undefined || !nonce) {
    return fail('MISSING_SIGNED_FIELDS', {
      received: {
        signature: Boolean(sigHeader),
        digest: Boolean(digestHeader),
        date: dateRaw ?? null,
        nonce: Boolean(nonce),
      },
    });
  }

  const date = Number(dateRaw);
  if (!Number.isInteger(date) || date <= 0) return fail('BAD_DATE', { dateRaw });

  // 新鲜度与 nonce 窗口共用 W：|now - date| <= W 视为窗口内（边界含等号）。
  const skewSeconds = Math.abs(nowSec - date);
  const fresh = skewSeconds <= windowSeconds;
  if (!fresh) {
    return fail('STALE_DATE', { date, now: nowSec, skewSeconds, windowSeconds });
  }

  // 先核摘要：body 被改而摘要头没动，直接在这里拦下。
  const expectedDigest = digestBody(body);
  if (!safeEqual(digestHeader, expectedDigest)) {
    return fail('DIGEST_MISMATCH', { expectedDigest, gotDigest: digestHeader });
  }

  const match = SIGNATURE_VALUE_RE.exec(sigHeader);
  if (!match) return fail('BAD_SIGNATURE_FORMAT');

  // 原文用「收到的」摘要/日期/nonce 重拼，与客户端签名时的规则一致。
  const canonical = buildCanonical({ method, target, digest: digestHeader, date: dateRaw, nonce });
  const expectedSignature = hmacSign(canonical, secret);
  if (!safeEqual(match[1], expectedSignature)) {
    return fail('BAD_SIGNATURE');
  }

  return {
    ok: true,
    code: 'OK',
    signatureOk: true,
    fresh: true,
    method,
    target,
    date,
    nonce,
    digest: digestHeader,
    canonical,
  };
}

// 有状态的 nonce 去重表：窗口内同一 nonce 只放行第一次。
// 生产多实例部署时把这张表换成 Redis 一条原子命令：
//   SET sig:nonce:<keyId>:<nonce> 1 NX EX 300
// 首次 SET 成功、重复返回 nil，判定语义与本类完全一致。
export class ReplayGuard {
  constructor(options = {}) {
    this.windowSeconds = options.windowSeconds ?? SIGN_WINDOW_SECONDS;
    this.maxEntries = options.maxEntries ?? 200_000; // 内存硬顶，防止异常流量把表撑爆
    this.clock = options.now ?? (() => Math.floor(Date.now() / 1000));
    // nonce -> { firstSeen: 首次登记秒, count: 出现次数 }
    this._seen = new Map();
  }

  _now() {
    return typeof this.clock === 'function' ? this.clock() : this.clock;
  }

  // 清掉年龄超过窗口的记录；窗口外的 nonce 可以忘掉。
  sweep(nowSec = this._now()) {
    let removed = 0;
    for (const [nonce, rec] of this._seen) {
      if (nowSec - rec.firstSeen > this.windowSeconds) {
        this._seen.delete(nonce);
        removed += 1;
      }
    }
    return removed;
  }

  get size() {
    return this._seen.size;
  }

  has(nonce, nowSec = this._now()) {
    const rec = this._seen.get(nonce);
    return Boolean(rec && nowSec - rec.firstSeen <= this.windowSeconds);
  }

  // 判定与登记一体。返回 duplicate=true 即重放；occurrences 是该 nonce
  // 在窗口内的出现次数，达到 REPLAY_DUPLICATE_AT（2）就判重放。
  check(nonce, options = {}) {
    if (!nonce) throw new Error('ReplayGuard.check 需要 nonce');
    const nowSec = options.now ?? this._now();
    const windowSeconds = options.windowSeconds ?? this.windowSeconds;
    this.sweep(nowSec);

    const rec = this._seen.get(nonce);
    if (rec) {
      rec.count += 1;
      return {
        duplicate: true,
        code: 'REPLAY',
        occurrences: rec.count,
        threshold: REPLAY_DUPLICATE_AT,
        firstSeen: rec.firstSeen,
      };
    }

    this._seen.set(nonce, { firstSeen: nowSec, count: 1 });
    if (this._seen.size > this.maxEntries) this._evictOldest();
    return {
      duplicate: false,
      code: 'ACCEPTED',
      occurrences: 1,
      threshold: REPLAY_DUPLICATE_AT,
      firstSeen: nowSec,
      expiresAt: nowSec + windowSeconds,
    };
  }

  // Map 按插入序遍历，超容量时先淘汰最早登记的条目，给内存上硬顶。
  _evictOldest() {
    const excess = this._seen.size - this.maxEntries;
    let deleted = 0;
    for (const key of this._seen.keys()) {
      this._seen.delete(key);
      deleted += 1;
      if (deleted >= excess) break;
    }
  }

  clear() {
    this._seen.clear();
  }
}

// 服务端完整入口：先跑确定性的纯验签，再跑有状态的重放判定。
// 注意两层结果分开：重放请求的 verification.ok 仍然是 true（签名本身
// 合法），被挡的原因是 stage='replay'、code='REPLAY'。
export function authenticate(request, options = {}) {
  const verification = verifySignature(request, options);
  if (!verification.ok) {
    return { accepted: false, stage: 'signature', code: verification.code, verification };
  }
  const guard = options.guard;
  if (!guard) {
    return { accepted: true, stage: 'none', code: 'OK', verification };
  }
  const replay = guard.check(verification.nonce, { now: options.now });
  if (replay.duplicate) {
    return { accepted: false, stage: 'replay', code: 'REPLAY', verification, replay };
  }
  return { accepted: true, stage: 'replay', code: 'OK', verification, replay };
}

// 测试/演练用：模拟 CDN 回源链路对请求头的改写。
// 签名 v2 不覆盖 host/content-type，也不签 CDN 追加的头，所以经过
// 这一层之后验签结论不变；body 仍是源站框架解压后的应用字节。
export function simulateCdnForward(request, options = {}) {
  const headers = headerMap(request?.headers);
  headers.host = options.originHost ?? 'origin.internal:8080'; // CDN 用回源主机替换 Host
  if (headers['content-type'] && !/charset=/i.test(headers['content-type'])) {
    headers['content-type'] = `${headers['content-type']}; charset=utf-8`; // 参数规范化
  }
  headers['content-encoding'] = 'gzip'; // 压缩带来的传输编码声明
  headers['x-cdn-edge'] = options.edge ?? 'edge-sh-01';
  headers.via = '1.1 cdn-edge';
  return { ...request, headers };
}
