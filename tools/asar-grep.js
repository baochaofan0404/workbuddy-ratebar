// 在 asar 内按路径过滤 + 关键字搜索（只读需要的区间，不整包解包）
// 用法: node asar-grep.js <asar> <路径正则> <关键字> [前向字符数] [最多命中数]
const fs = require('fs');
const asarPath = process.argv[2];
const pathRe = new RegExp(process.argv[3]);
const kw = process.argv[4];
const ctxN = Number(process.argv[5] || 120);
const maxHits = Number(process.argv[6] || 6);

const fd = fs.openSync(asarPath, 'r');
const sizeBuf = Buffer.alloc(8);
fs.readSync(fd, sizeBuf, 0, 8, 0);
const headerSize = sizeBuf.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 8);
const strLen = headerBuf.readUInt32LE(4);
const header = JSON.parse(headerBuf.slice(8, 8 + strLen).toString('utf8'));
const base = 8 + headerSize;

const entries = [];
(function walk(node, prefix) {
  for (const [name, v] of Object.entries(node.files || {})) {
    const p = prefix + '/' + name;
    if (v.files) walk(v, p);
    else if (pathRe.test(p) && v.size > 0 && v.size < 40 * 1024 * 1024 && Number.isFinite(Number(v.offset))) entries.push({ p, offset: Number(v.offset), size: v.size });
  }
})(header, '');

let hits = 0;
const kwBuf = Buffer.from(kw, 'utf8');
for (const e of entries) {
  if (hits >= maxHits) break;
  const buf = Buffer.alloc(e.size);
  fs.readSync(fd, buf, 0, e.size, base + e.offset);
  let idx = buf.indexOf(kwBuf);
  if (idx < 0) continue;
  let n = 0;
  while (idx >= 0 && n < 4 && hits < maxHits) {
    const s = Math.max(0, idx - ctxN);
    const t = Math.min(buf.length, idx + kw.length + ctxN);
    console.log('---', e.p, '@' + idx);
    console.log(buf.slice(s, t).toString('utf8').replace(/\n/g, '\\n'));
    hits++; n++;
    idx = buf.indexOf(kwBuf, idx + 1);
  }
}
console.log('=== matched files scanned:', entries.length, 'hits:', hits);
