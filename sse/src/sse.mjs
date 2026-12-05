
// 服务端推送：事件格式化、重连、断点续推、心跳
export function formatEvent({ id, event, data, retry }) {
  const lines = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  if (retry !== undefined) lines.push(`retry: ${retry}`);
  for (const line of String(data ?? '').split('\n')) lines.push(`data: ${line}`);
  return lines.join('\n') + '\n\n';
}

// 解析：客户端从 Last-Event-ID 恢复，服务端从该 id 之后推
export function parseLastEventId(header) {
  const s = String(header ?? '').trim();
  return s === '' ? null : s;
}

export function since(events, lastId) {
  if (lastId === null) return [...events];
  const i = events.findIndex((e) => String(e.id) === String(lastId));
  return i < 0 ? [...events] : events.slice(i + 1);
}

// 心跳：太久没数据连接会被中间设备断开，要定期发注释行
export function heartbeat(intervalMs, now, lastSentAt) {
  if (!(intervalMs > 0)) return false;
  return now - lastSentAt >= intervalMs;
}

// 背压：客户端消费慢时缓冲会涨，超限要断开而不是无限攒
export function shouldDrop(buffered, { maxBuffer = 100 } = {}) {
  return buffered > maxBuffer;
}
