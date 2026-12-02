
// 请求序列回放：把一串纯数据请求（可 JSON 序列化）交给会话服务逐拍执行，
// 产出「登录状态向量」。同一串 trace 在等价初始条件下重放两次，向量必须逐拍相同——
// 这是题目明文验收：同一串请求重放两次要给同样的登录状态。

export function createVirtualClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    set(ms) { t = ms; },
    tick(ms) { t += ms; },
    value: () => t,
  };
}

// trace 步骤：
//   { at?, op:'login', as?, userId, hardware?, installId?, ip?, dc? }
//   { at?, op:'call',  ref|sessionId, ip?, dc?, path? }
//   { at?, op:'logout', ref|sessionId }
//   { at?, op:'logoutAll', userId }
// `as` 给登录返回的 sessionId 起别名（如 'A'/'B'），后续步骤用 ref 引用，
// 这样 trace 本身不依赖任何运行时生成的 id，是一串可录制、可重放的纯请求。
export function runTrace(service, trace, clock = createVirtualClock(), { ids: initialIds } = {}) {
  const ids = new Map(initialIds instanceof Map ? initialIds : Object.entries(initialIds ?? {})); // 别名 -> 最近一次拿到的 sessionId
  const states = [];
  const resolveId = (step) => (step.sessionId ?? ids.get(step.ref) ?? null);

  for (let i = 0; i < trace.length; i++) {
    const step = trace[i];
    if (typeof step.at === 'number') clock.set(step.at);
    const at = clock.now();
    let out;
    if (step.op === 'login') {
      out = service.login(step.userId, {
        hardware: step.hardware,
        installId: step.installId,
        ip: step.ip,
        dc: step.dc,
      });
      if (step.as) ids.set(step.as, out.sessionId);
      states.push({ i, at, op: 'login', as: step.as ?? null, userId: step.userId, state: sanitize(out) });
    } else if (step.op === 'call') {
      const sid = resolveId(step);
      out = service.request(sid, { ip: step.ip, dc: step.dc, path: step.path });
      // 轮换型旧实现会在成功响应里带回新 id；客户端（回放器）像真实客户端一样更新持有值。
      if (out.authenticated && out.sessionId && step.ref) ids.set(step.ref, out.sessionId);
      states.push({ i, at, op: 'call', ref: step.ref ?? null, path: step.path ?? null, state: sanitize(out) });
    } else if (step.op === 'logout') {
      const sid = resolveId(step);
      out = { ok: service.logout(sid), sessionId: sid };
      if (step.ref) ids.delete(step.ref);
      states.push({ i, at, op: 'logout', ref: step.ref ?? null, state: sanitize(out) });
    } else if (step.op === 'logoutAll') {
      out = { destroyed: service.logoutAll(step.userId), userId: step.userId };
      for (const [k, v] of ids) if (v) ids.delete(k);
      states.push({ i, at, op: 'logoutAll', userId: step.userId, state: sanitize(out) });
    } else {
      throw new Error(`未知 trace 步骤 op: ${step.op}`);
    }
  }
  return { states, finalIds: Object.fromEntries(ids) };
}

// 只保留登录状态相关字段，去掉函数/内部对象，保证可 JSON 比较。
function sanitize(obj) {
  return JSON.parse(JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
}

export function stateVectorKey(result) {
  return JSON.stringify(result.states);
}

// 逐拍比较两次回放的登录状态向量，返回第一个不一致的位置（null 表示完全一致）。
export function firstDivergence(a, b) {
  const sa = a.states;
  const sb = b.states;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i++) {
    if (JSON.stringify(sa[i]) !== JSON.stringify(sb[i])) return { index: i, a: sa[i] ?? null, b: sb[i] ?? null };
  }
  return null;
}
