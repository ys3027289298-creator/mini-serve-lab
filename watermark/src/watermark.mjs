
// 水印：图样平铺位置、强度、可追溯标识、抗裁剪
export function tile(area, pattern) {
  const cols = Math.ceil(area.width / pattern.width);
  const rows = Math.ceil(area.height / pattern.height);
  const out = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out.push({
        x: c * pattern.width + (r % 2 ? pattern.width / 2 : 0),
        y: r * pattern.height,
        text: pattern.text,
        rotate: pattern.rotate ?? -20,
      });
    }
  }
  return out;
}

// 强度：太淡看不见防不住，太浓影响阅读
export function opacity(level, { min = 0.04, max = 0.12 } = {}) {
  const t = Math.max(0, Math.min(1, level));
  return min + (max - min) * t;
}

// 追溯标识：每个用户的水印要能对应回他，但不能是明文工号。
// 由用户 + 签发时间 + 当期盐哈希而来，不含文件内容：
// 否则同一份内容两个人下载会得到同一个标识，反查只能查到"这份文件"，
// 查不到"这个人"。时间让同一用户的不同次导出也能区分。
export function mark(userId, hash, salt, at) {
  if (!userId) throw new Error('没有用户的导出无法反查');
  if (at === undefined) throw new Error('标识必须带签发时间');
  return hash(`${userId}|${salt}|${at}`).slice(-8).toUpperCase();
}

// 反查表：标识本身不可逆，只有拿着这张表的一侧能还原到人。
// 表不能跟着文件走，否则和明文工号没有区别。
export function createRegistry() {
  const byCode = new Map();
  return {
    bind(code, userId, at) {
      const prev = byCode.get(code);
      // 截断后的标识有碰撞可能，撞到另一个人时宁可报错也不能串人
      if (prev && prev.userId !== userId) throw new Error(`标识冲突：${code}`);
      byCode.set(code, { userId, at });
    },
    resolve(code) { return byCode.get(code) ?? null; },
    size() { return byCode.size; },
  };
}

// 盐轮换：周期由追查窗口的长度定出，一个窗口一期。
// 只留当期的话，紧挨轮换前导出的文件在窗口末尾就反查不了，
// 所以轮换后要留上一期，保留期是窗口的两倍。
export function saltWindow(windowMs) {
  if (!(windowMs > 0)) throw new Error('追查窗口必须为正');
  return { epochMs: windowMs, keepEpochs: 2, retentionMs: 2 * windowMs };
}

export function epochOf(at, epochMs) {
  return Math.floor(at / epochMs);
}

// 导出这一环要自己盖标识：预览层的水印是前端画的，不随导出走。
// 盖章失败就拒绝导出，宁可导不出也不产出无法追溯的文件。
export function stamp(file, code, { strength = 1, pattern } = {}) {
  if (!code) throw new Error('导出文件缺少可追溯标识');
  const p = pattern ?? { width: 160, height: 120, text: code };
  return {
    ...file,
    watermark: { code, opacity: opacity(strength), marks: tile(file, p) },
  };
}

export function assertStamped(out) {
  if (!out?.watermark?.code) throw new Error('导出文件缺少可追溯标识');
  return out;
}

// 抗裁剪：水印要铺满而不是只放一个角落，否则裁掉就没了
export function coverage(area, pattern) {
  const needed = Math.ceil(area.width / pattern.width) * Math.ceil(area.height / pattern.height);
  return { needed, sparse: needed < 4 };
}
