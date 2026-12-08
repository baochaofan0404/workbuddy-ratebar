// 从 asar 里按需解出单个文件（不解整包）
// 用法: node asar-extract.js <asar> <内部路径> <输出文件>
const fs = require('fs');
const asarPath = process.argv[2];
const inner = process.argv[3];
const out = process.argv[4];

const fd = fs.openSync(asarPath, 'r');
const sizeBuf = Buffer.alloc(8);
fs.readSync(fd, sizeBuf, 0, 8, 0);
const headerSize = sizeBuf.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 8);
const strLen = headerBuf.readUInt32LE(4);
const header = JSON.parse(headerBuf.slice(8, 8 + strLen).toString('utf8'));

const parts = inner.split('/').filter(Boolean);
let node = header;
for (const p of parts) {
  node = node.files && node.files[p];
  if (!node) { console.error('not found:', inner, 'at', p); process.exit(1); }
}
if (node.files) { console.error('it is a directory'); process.exit(1); }
const base = 8 + headerSize;
const start = base + Number(node.offset);
const buf = Buffer.alloc(node.size);
const fdr = fs.openSync(asarPath, 'r');
fs.readSync(fdr, buf, 0, node.size, start);
fs.writeFileSync(out, buf);
console.log('extracted', inner, node.size, 'bytes ->', out);
