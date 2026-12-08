/* 把 .lnk 里的 LinkTargetIDList 拆成一个个 ItemID 打出来，用作构造模板。
 * 用法：node tools/idl-dump.mjs <某个.lnk>
 */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: node tools/idl-dump.mjs <file.lnk>'); process.exit(1); }
const buf = fs.readFileSync(file);

const headerSize = buf.readUInt32LE(0);
const flags = buf.readUInt32LE(20);
console.log(`headerSize=${headerSize} flags=0x${flags.toString(16)} total=${buf.length}`);

let p = headerSize;
if (!(flags & 0x1)) { console.log('没有 IDList'); process.exit(0); }

const idlSize = buf.readUInt16LE(p);
console.log(`IDList store size = ${idlSize}`);
p += 2;
const end = p + idlSize;

let n = 0;
while (p < end) {
  const itemSize = buf.readUInt16LE(p);
  if (itemSize === 0) { console.log('  <terminator 0x0000>'); break; }
  const type = buf[p + 2];
  const chunk = buf.subarray(p, p + itemSize);
  const ansi = chunk.toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  const utf16 = chunk.toString('utf16le').replace(/[^\x20-\x7e\u4e00-\u9fff]/g, '.');
  console.log(`  [${n}] size=${itemSize} (0x${itemSize.toString(16)}) type=0x${type.toString(16).padStart(2, '0')}`);
  console.log(`       hex: ${chunk.toString('hex')}`);
  console.log(`       asc: ${ansi}`);
  console.log(`       u16: ${utf16}`);
  p += itemSize;
  n++;
}
console.log(`items=${n}, consumed until ${p}, end=${end}`);
