// 读取 Electron asar 头部，列出文件（不整体解包，183MB 也能秒出）
const fs = require('fs');
const path = require('path');

const asarPath = process.argv[2];
const filter = process.argv[3] || '';
const fd = fs.openSync(asarPath, 'r');
const sizeBuf = Buffer.alloc(8);
fs.readSync(fd, sizeBuf, 0, 8, 0);
const headerSize = sizeBuf.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 8);
const strLen = headerBuf.readUInt32LE(4);
const json = headerBuf.slice(8, 8 + strLen).toString('utf8');
const header = JSON.parse(json);

const rows = [];
function walk(node, prefix) {
  for (const [name, v] of Object.entries(node.files || {})) {
    const p = prefix + '/' + name;
    if (v.files) walk(v, p);
    else rows.push({ p, size: v.size || 0 });
  }
}
walk(header, '');
rows.sort((a, b) => b.size - a.size);
const out = rows.filter(r => !filter || r.p.includes(filter));
for (const r of out.slice(0, Number(process.env.LIMIT || 60))) {
  console.log((r.size / 1024 / 1024).toFixed(2).padStart(8), 'MB', r.p);
}
console.log('--- total files:', rows.length, ' matched:', out.length);
