
import { createHmac, timingSafeEqual } from 'node:crypto';

// 重定向：链长限制、循环检测、方法保持、相对地址
export function resolve(base, location) {
  if (/^https?:\/\//i.test(location)) return location;
  if (location.startsWith('/')) {
    const m = /^(https?:\/\/[^/]+)/.exec(base);
    return m ? m[1] + location : location;
  }
  return base.replace(/\/[^/]*$/, '/') + location;
}

export function follow(chain, { maxHops = 5 } = {}) {
  const seen = new Set();
  for (let i = 0; i < chain.length; i++) {
    if (i >= maxHops) return { ok: false, reason: 'too_many_hops', hops: i };
    if (seen.has(chain[i])) return { ok: false, reason: 'loop', at: chain[i] };
    seen.add(chain[i]);
  }
  return { ok: true, hops: chain.length };
}

// 方法：301 和 302 在历史实现里会把 POST 变成 GET，307 和 308 才保持
export function keepMethod(status) {
  return [307, 308].includes(status) ? { keep: true } : { keep: false, becomes: 'GET' };
}

// ---- 开放跳转防护 ------------------------------------------------------------
// 登录回跳的目标从查询串里读，攻击者可以随便填，因此服务端必须按固定管线校验：
//   原始入参 → 完整解码 → 规范化分类 → 白名单判定
// 三个顺序都不能换：先校验后解码等于没校验；相对地址不规范化就漏掉协议相对地址。

// 解码：攻击者会把目标做多重 percent-encoding，只解一次还藏得住恶意主机。
// 这里循环解到不再变化为止；decodeURIComponent 解不动（含裸 %）就按原样交出，
// 交给后面的规范化去拒绝，而不是在校验之后再补一次解码。
export function decodeTarget(raw) {
  let s = String(raw ?? '');
  for (let i = 0; i < 5; i++) {
    let next;
    try {
      next = decodeURIComponent(s);
    } catch {
      break;
    }
    if (next === s) break;
    s = next;
  }
  return s;
}

// 规范化：把目标分成内部相对地址与外部绝对地址两类。
// 以两个斜杠开头的 //evil.com 是协议相对地址，浏览器会按当前协议补成
// https://evil.com 跳到站外，不能当成普通相对路径直接放行。
// 反斜杠在浏览器里会被当成斜杠（/\evil.com、\/\evil.com），同样先归一。
export function normalizeTarget(location) {
  let s = String(location ?? '').trim().replace(/\\/g, '/');

  // 非 http(s) 的 scheme（javascript:、data: 等）没有可白名单的主机，直接拒
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (scheme && !/^https?$/i.test(scheme[1])) {
    return { kind: 'blocked', host: '', reason: 'bad_scheme', scheme: scheme[1].toLowerCase() };
  }

  if (/^https?:\/\//i.test(s) || s.startsWith('//')) {
    // 浏览器会把连续前导斜杠折叠成 //，先折叠再取主机，避免 ///evil.com 漏判
    s = s.replace(/^(https?:)?\/+/i, '$1//');
    const m = /^(?:https?:)?\/\/([^/?#]*)/i.exec(s);
    // 主机位为空（http:///x）或带非法字符都算畸形，按拒绝处理
    const authority = (m ? m[1] : '').replace(/\/+$/, '');
    if (!authority || /[^a-z0-9.\-:[\]@]/i.test(authority)) {
      return { kind: 'blocked', host: '', reason: 'malformed' };
    }
    // 只拿主机位做名单比对：剥掉用户信息与端口，小写、去尾点
    const host = authority.split('@').pop().split(':')[0].replace(/\.$/, '').toLowerCase();
    if (!host || host.includes('*')) return { kind: 'blocked', host: '', reason: 'malformed' };
    return { kind: 'external', host };
  }

  // 单斜杠开头的站内路径，以及普通相对路径，都落在当前源下，属内部跳转
  if (s.startsWith('/') || !scheme) return { kind: 'internal', host: '' };
  return { kind: 'blocked', host: '', reason: 'malformed' };
}

// 名单匹配：默认精确主机；条目以 *. 开头时只匹配多出来的子域，且不跨标签段。
// 例如 *.partner.com 放行 a.partner.com，但不会放行 partner.com 或 evilpartner.com。
export function hostAllowed(host, allowedHosts) {
  const h = String(host ?? '').toLowerCase();
  for (const raw of allowedHosts ?? []) {
    const entry = String(raw).trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // .partner.com
      if (h.endsWith(suffix) && h.length > suffix.length && !h.slice(0, -suffix.length).includes('.')) {
        return entry;
      }
    } else if (entry === h) {
      return entry;
    }
  }
  return null;
}

// 目标：重定向到外部域之前要校验，否则会被当成开放跳转。
// 入参应为解码后的目标；协议相对地址在规范化阶段就会暴露真实主机，同样受名单约束。
export function safeTarget(location, allowedHosts) {
  const t = normalizeTarget(location);
  if (t.kind === 'internal') return { ok: true, external: false };
  if (t.kind === 'blocked') return { ok: false, reason: t.reason, host: t.host };
  const by = hostAllowed(t.host, allowedHosts);
  return by
    ? { ok: true, external: true, host: t.host, by }
    : { ok: false, reason: 'open_redirect', host: t.host };
}

// 统一入口：服务端跳转接口只准走这一条管线。
// 先完整解码，再规范化、再判定，拿到结果后原样用于 Location，禁止再解码一次。
// 纯函数：同一入参任意重放，判定与命中条目都一致。
export function checkRedirect(rawTarget, allowedHosts) {
  const decoded = decodeTarget(rawTarget);
  const verdict = safeTarget(decoded, allowedHosts);
  return { ...verdict, decoded };
}

// ---- 白名单配置：可热更、需审批、留审计 --------------------------------------
// 名单不再硬编码：运营提申请，审批人通过后生效；每次变更都记录是谁批的、改了什么，
// 出问题可按审计记录回溯。审批未通过的申请不改变生效名单（fail-closed）。
export class RedirectConfig {
  constructor(initialHosts = [], { now = () => Date.now() } = {}) {
    this.#now = now;
    this.#hosts = [...new Set(initialHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean))];
    this.#audit = [];
  }

  #now;
  #hosts;
  #audit;

  hosts() {
    return [...this.#hosts];
  }

  // action: add / remove；approver 为实际审批人，applicant 为业务申请人
  update(host, action, { applicant, approver }) {
    const h = String(host ?? '').trim().toLowerCase();
    if (!h) return { applied: false, reason: 'empty_host' };
    if (!applicant || !approver) return { applied: false, reason: 'approval_required' };
    if (!['add', 'remove'].includes(action)) return { applied: false, reason: 'bad_action' };

    const exists = this.#hosts.includes(h);
    if (action === 'add' && exists) return { applied: false, reason: 'duplicate' };
    if (action === 'remove' && !exists) return { applied: false, reason: 'not_listed' };

    if (action === 'add') this.#hosts.push(h);
    else this.#hosts = this.#hosts.filter((x) => x !== h);

    const record = { id: this.#audit.length + 1, at: this.#now(), action, host: h, applicant, approver };
    this.#audit.push(record);
    return { applied: true, record, hosts: this.hosts() };
  }

  auditLog() {
    return this.#audit.map((r) => ({ ...r }));
  }

  // 便捷封装：判定始终读当前生效名单，配置热更后立即生效，无需发版
  check(rawTarget) {
    return checkRedirect(rawTarget, this.#hosts);
  }
}

// ---- 对照方案：签名跳转 ------------------------------------------------------
// 不依赖名单：发跳转链接的一方用密钥对目标签名，跳转接口只认验签通过的目标。
// 省掉名单维护，代价是要管好密钥（轮换、泄漏吊销），且只能放自己签过的链接。
export function signRedirect(target, secret) {
  if (!secret) throw new Error('secret_required');
  const mac = createHmac('sha256', secret).update(String(target)).digest('base64url');
  return { target, sig: mac };
}

export function verifyRedirectSignature(target, sig, secret) {
  if (!secret) return { ok: false, reason: 'secret_required' };
  if (!sig) return { ok: false, reason: 'missing_sig' };
  const expected = createHmac('sha256', secret).update(String(target ?? '')).digest();
  let got;
  try {
    got = Buffer.from(String(sig), 'base64url');
  } catch {
    return { ok: false, reason: 'bad_sig' };
  }
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
    return { ok: false, reason: 'bad_sig' };
  }
  // 验签发生在解码之前：签名覆盖的是原始入参，验过之后再走解码 + 白名单/直接放行，
  // 同样不允许“先过校验、再解码”的顺序。
  return { ok: true, target: String(target) };
}
