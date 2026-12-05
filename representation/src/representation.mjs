// 表示层：同一条数据按协商出的内容类型渲染，缓存按「地址 + 类型」分键
//
// 三条不变量（本模块的全部设计都围着它们转）：
// 1. 缓存键的维度 = 地址 + 选中的内容类型；只有一种可协商类型时才省掉第二个维度
// 2. 序列化的字段来源 = 唯一的 data model；JSON/XML 只是渲染方式，不各自维护字段
// 3. 默认内容类型只在一处定义（应用侧）；代理只透传 Accept，不拿自己的默认去兜底

const VARY_HEADERS = ['accept', 'accept-encoding', 'accept-language'];
const SEP = '|';

// 去掉参数，得到用于比较和分键的基础类型
export function baseType(type) {
  return String(type ?? '').split(';')[0].trim().toLowerCase();
}

// ---------- 协商 ----------

// 解析 Accept：逗号分隔、q 权重、按权重降序
// 同权重时保持请求头里的顺序（稳定排序），同一请求重放结果不会漂
export function parseAccept(header) {
  const list = String(header ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s, i) => {
      const [type, ...ps] = s.split(';').map((x) => x.trim());
      let q = 1;
      for (const p of ps) {
        const m = /^q=([\d.]+)$/.exec(p);
        if (m) {
          const v = parseFloat(m[1]);
          if (Number.isFinite(v)) q = Math.min(1, Math.max(0, v));
        }
      }
      return { type: baseType(type), q, i };
    });
  list.sort((a, b) => b.q - a.q || a.i - b.i);
  return list.map(({ type, q }) => ({ type, q }));
}

// 单个声明在服务端名单里的命中：精确 > 类型通配 > 全通配
// 通配取名单里第一个符合条件的；固定名单顺序保证同一请求总有同一答案
function matchDeclared(declared, offered) {
  if (offered.includes(declared)) return declared;
  if (declared === '*/*') return offered[0] ?? null;
  if (declared.endsWith('/*')) {
    const major = declared.slice(0, -2);
    return offered.find((o) => o.split('/')[0] === major) ?? null;
  }
  return null;
}

// 协商：按 Accept 声明的顺序、也就是 q 从高到低，返回最先命中的那个
// 没有任何可接受类型时返回 null（严格模式），由调用方决定 406 还是回退
export function negotiate(accept, offered, { defaultType = null } = {}) {
  const declared = parseAccept(accept);
  if (!declared.length) {
    return { type: defaultType ?? offered[0] ?? null, explicit: false, q: null };
  }
  for (const { type, q } of declared) {
    if (q <= 0) continue; // q=0 是明确拒绝
    const hit = matchDeclared(type, offered);
    if (hit) return { type: hit, explicit: true, q };
  }
  return { type: null, explicit: true, q: null };
}

// 处理请求头：无声明走默认；有声明但都不接受时，严格拒绝或宽松回退
// 回退是显式选项，默认严格——契约清晰优先，客户端升级的麻烦由版本策略解决
export function resolveType(headers, { offered, defaultType = offered[0], onNoMatch = 'reject' } = {}) {
  if (onNoMatch !== 'reject' && onNoMatch !== 'fallback') {
    throw new TypeError(`onNoMatch 只能是 reject 或 fallback: ${onNoMatch}`);
  }
  const accept = headers?.accept ?? headers?.Accept ?? '';
  const r = negotiate(accept, offered, { defaultType });
  if (r.type) return r;
  if (onNoMatch === 'fallback') {
    return { type: defaultType ?? null, explicit: false, fallback: true, q: null };
  }
  return { type: null, explicit: true, rejected: true, q: null };
}

// ---------- 序列化：单一数据模型 ----------

// 模型是字段清单的唯一来源；渲染器只能读它，不能自己列字段
export function defineModel(fields) {
  return fields.map((f) => (typeof f === 'string' ? { name: f } : { ...f }));
}

export function fieldNames(model) {
  return model.map((f) => f.name);
}

// 按模型投影：模型里没有的字段一律不出现，模型里有而数据缺的补 null
// 两个渲染器都从这里取数，所以字段多少不可能分叉
export function project(model, data = {}) {
  const out = {};
  for (const { name } of model) out[name] = data[name] === undefined ? null : data[name];
  return out;
}

function xmlText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) v = v.join(',');
  else if (typeof v === 'object') v = JSON.stringify(v);
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderJson(model, data) {
  return JSON.stringify(project(model, data));
}

export function renderXml(model, data, { root = 'record' } = {}) {
  const p = project(model, data);
  const body = fieldNames(model)
    .map((n) => `<${n}>${xmlText(p[n])}</${n}>`)
    .join('');
  return `<${root}>${body}</${root}>`;
}

// 类型只决定渲染方式，不决定字段清单
export function serialize(model, type, data, { root = 'record' } = {}) {
  const t = baseType(type);
  if (t === 'application/json' || t === 'text/json') return renderJson(model, data);
  if (t === 'application/xml' || t === 'text/xml') return renderXml(model, data, { root });
  return null;
}

// 校验用：从两种输出里各抽字段名，应当完全一致
export function fieldsOfJson(text) {
  return Object.keys(JSON.parse(text));
}

// 只数字段元素：先剥掉最外层包裹元素（字段都不嵌套），再取标签名
export function fieldsOfXml(text) {
  const m = /^<([A-Za-z_][A-Za-z0-9_.:-]*)>([\s\S]*)<\/\1>$/.exec(String(text).trim());
  const inner = m ? m[2] : String(text);
  return [...inner.matchAll(/<([A-Za-z_][A-Za-z0-9_.:-]*)>/g)].map((x) => x[1]);
}

// ---------- 缓存键：地址 + 选中类型 ----------

// 可协商类型多于一种时，类型是键的一个维度；只有一种时加不加结果都一样，省掉
export function cacheKeyParts(url, chosen, offered) {
  const multi = Array.isArray(offered) && offered.length > 1;
  return multi ? [String(url), baseType(chosen)] : [String(url)];
}

export function cacheKey(url, chosen, offered) {
  return cacheKeyParts(url, chosen, offered).join(SEP);
}

// 变体缓存：同一地址下按类型分开存，网页端与移动端的响应不会互相串
export function createVariantCache({ ttlMs = 1000, now = () => Date.now() } = {}) {
  const data = new Map(); // url -> Map<type, { value, at }>
  const pending = new Map(); // `${url}|${type}` -> Promise
  return {
    async get(url, type, loader) {
      const t = baseType(type);
      const hit = data.get(url)?.get(t);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const pk = `${url}${SEP}${t}`;
      if (pending.has(pk)) return pending.get(pk);
      const p = (async () => {
        try {
          const value = await loader();
          if (!data.has(url)) data.set(url, new Map());
          data.get(url).set(t, { value, at: now() });
          return value;
        } finally {
          pending.delete(pk);
        }
      })();
      pending.set(pk, p);
      return p;
    },
    set(url, type, value) {
      if (!data.has(url)) data.set(url, new Map());
      data.get(url).set(baseType(type), { value, at: now() });
    },
    // 一个地址的所有变体一起失效，避免只清掉 JSON 留下 XML 旧值
    invalidate(url) {
      data.delete(url);
    },
    invalidateType(url, type) {
      const m = data.get(url);
      if (m) m.delete(baseType(type));
      if (m && !m.size) data.delete(url);
    },
    typesFor(url) {
      return [...(data.get(url)?.keys() ?? [])];
    },
    size() {
      let n = 0;
      for (const m of data.values()) n += m.size;
      return n;
    },
  };
}

// ---------- 代理与默认值 ----------

// 代理只做透传：不配置自己的默认类型，也不往请求里注入任何类型偏好
// legacyDefaultType 仅用于识别旧配置（审计会把它算成第二个定义点），转发时永远忽略
export function createProxy({ legacyDefaultType = null } = {}) {
  return {
    legacyDefaultType,
    forward(headers = {}) {
      const out = {};
      for (const [k, v] of Object.entries(headers)) {
        const lk = k.toLowerCase();
        if (VARY_HEADERS.includes(lk)) out[lk] = v;
      }
      return out;
    },
  };
}

// 生效的默认值只有应用那一处：代理配了默认也不算数
export function effectiveDefault(app) {
  return app.defaultType;
}

// 两个默认值不一致时，旧代理会让未声明类型的客户端拿到代理的默认，而不是应用的
export function defaultConflict(app, proxy) {
  return !!(app?.defaultType && proxy?.legacyDefaultType && app.defaultType !== proxy.legacyDefaultType);
}

// 审计三个数：缓存键维度、字段来源数、默认值定义点
export function audit(app, proxy = null, url = '/') {
  return {
    keyDimensions: app.cacheKeyParts(url, app.defaultType).length,
    fieldSources: app.fieldSourceCount,
    defaultSites: [app.defaultType, proxy?.legacyDefaultType].filter((v) => v != null).length,
  };
}

// ---------- 组装 ----------

export function createApp({
  model,
  offered = ['application/json', 'application/xml'],
  defaultType = offered[0],
  onNoMatch = 'reject',
  root = 'record',
} = {}) {
  if (!offered.length) throw new TypeError('offered 至少要有一种类型');
  if (!offered.includes(defaultType)) throw new TypeError(`defaultType 不在 offered 里: ${defaultType}`);
  const m = defineModel(model);
  const app = {
    model: m,
    offered: [...offered],
    defaultType,
    onNoMatch,
    root,
    // 字段来源数：模型这一处。两个渲染器共用，不各自维护清单
    fieldSourceCount: 1,
    choose(headers) {
      return resolveType(headers, { offered: app.offered, defaultType, onNoMatch });
    },
    serialize(type, data) {
      return serialize(m, type, data, { root });
    },
    cacheKey(url, chosen) {
      return cacheKey(url, chosen, app.offered);
    },
    cacheKeyParts(url, chosen) {
      return cacheKeyParts(url, chosen, app.offered);
    },
    // 一次请求的完整决策：类型、缓存键、是否拒绝
    plan(url, headers) {
      const r = app.choose(headers);
      if (!r.type) return { ...r, key: null, parts: null };
      const parts = app.cacheKeyParts(url, r.type);
      return { ...r, key: parts.join(SEP), parts };
    },
  };
  return app;
}
