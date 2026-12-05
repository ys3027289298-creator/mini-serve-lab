
// 多部分表单：边界解析、字段与文件分离、大小限制
export function boundaryOf(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType ?? ''));
  if (!m) return null;
  return (m[1] ?? m[2]).trim();
}

// 切分：按边界切段，段内首行是头、空行之后是内容
export function splitParts(body, boundary) {
  if (!boundary) return [];
  const delim = '--' + boundary;
  const raw = String(body).split(delim);
  const out = [];
  for (const seg of raw) {
    const s = seg.replace(/^\r?\n/, '');
    if (!s || s.startsWith('--')) continue;
    const idx = s.indexOf('\r\n\r\n');
    const sep = idx >= 0 ? 4 : (s.indexOf('\n\n') >= 0 ? 2 : -1);
    if (sep < 0) continue;
    const headText = s.slice(0, sep === 4 ? idx : s.indexOf('\n\n'));
    const content = s.slice((sep === 4 ? idx : s.indexOf('\n\n')) + sep).replace(/\r?\n$/, '');
    out.push({ head: headText, content, meta: parseHead(headText) });
  }
  return out;
}

function parseHead(head) {
  const meta = { name: null, filename: null, type: null };
  for (const line of String(head).split(/\r?\n/)) {
    const disp = /name="([^"]*)"/i.exec(line);
    if (/content-disposition/i.test(line) && disp) meta.name = disp[1];
    const fn = /filename="([^"]*)"/i.exec(line);
    if (fn) meta.filename = fn[1];
    const ct = /content-type:\s*(.+)/i.exec(line);
    if (ct) meta.type = ct[1].trim();
  }
  return meta;
}

export function classify(parts) {
  const fields = {};
  const files = [];
  for (const p of parts) {
    if (p.meta.filename) files.push({ name: p.meta.name, filename: p.meta.filename, type: p.meta.type, size: p.content.length });
    else if (p.meta.name) fields[p.meta.name] = p.content;
  }
  return { fields, files };
}

// 限制：单个文件与总量都要卡，超了要能指出是哪一个
export function checkLimits({ fields, files }, { maxFile = 1024, maxTotal = 4096 } = {}) {
  const over = files.filter((f) => f.size > maxFile);
  const total = files.reduce((a, f) => a + f.size, 0);
  return { ok: over.length === 0 && total <= maxTotal, over: over.map((f) => f.name), total };
}
