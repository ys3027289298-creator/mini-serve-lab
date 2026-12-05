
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

// 追溯标识：每个用户的水印要能对应回他，但不能是明文工号
export function mark(userId, hash, salt) {
  return hash(`${userId}|${salt}`).slice(-8).toUpperCase();
}

// 抗裁剪：水印要铺满而不是只放一个角落，否则裁掉就没了
export function coverage(area, pattern) {
  const needed = Math.ceil(area.width / pattern.width) * Math.ceil(area.height / pattern.height);
  return { needed, sparse: needed < 4 };
}
