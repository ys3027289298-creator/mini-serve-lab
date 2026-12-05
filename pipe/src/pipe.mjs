
// 流管道：分块、粘包拆分、超时、错误传播
export function createSplitter(delimiter) {
  let buf = '';
  return {
    push(chunk) {
      buf += String(chunk);
      const out = [];
      let i;
      while ((i = buf.indexOf(delimiter)) >= 0) {
        out.push(buf.slice(0, i));
        buf = buf.slice(i + delimiter.length);
      }
      return out;
    },
    // 结束时剩下的一定要吐出来，否则最后一条永远丢
    flush() { const r = buf; buf = ''; return r ? [r] : []; },
    get pending() { return buf.length; },
  };
}

// 固定长度分块：不够就等，超了要切
export function createFixedSplitter(size) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      const out = [];
      while (buf.length >= size) {
        out.push(buf.subarray(0, size));
        buf = buf.subarray(size);
      }
      return out;
    },
    flush() { const r = buf; buf = Buffer.alloc(0); return r.length ? [r] : []; },
    get pending() { return buf.length; },
  };
}

// 超时：一段时间没数据要判超时，不能无限等
export function idleTimeout(lastAt, now, { idleMs = 30000 } = {}) {
  return { timeout: now - lastAt >= idleMs, idle: now - lastAt };
}

// 错误传播：管道中任一环节出错，后面的都不该继续写
export function propagateError(stages, failedAt) {
  const idx = stages.indexOf(failedAt);
  if (idx < 0) return { aborted: [] };
  return { aborted: stages.slice(idx + 1), from: failedAt };
}
