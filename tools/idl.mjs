/* ============================================================================
 * LinkTargetIDList 构造器（[MS-SHLLINK] 2.2 / [MS-SHLLINK] 2.3）
 *
 * Explorer 对「没有 IDList 的 lnk」处理得很差：文件能被解析，但双击不执行。
 * 所以想要生成一个真正能用的快捷方式，必须把这条 item 链写出来。
 *
 * 结构（一个典型文件系统路径）：
 *   MyComputer (type 0x1F, CLSID 20D04FE0-...-08002B30309D)
 *   → 卷 (type 0x2F, "C:\")
 *   → 目录 (type 0x31, FileEntry)
 *   → 文件 (type 0x32, FileEntry)
 *   → 终止符 0x0000
 *
 * 这里只实现「8.3 名不超过 12 字节」的子集 —— 对本项目足够
 * (Windows / System32 / wscript.exe / WorkBuddy.exe 都塞得下)，
 * 超出范围的路径会直接抛错，不会生成残缺文件。
 * ========================================================================== */

const MY_COMPUTER = Buffer.from([
  0xe0, 0x4f, 0xd0, 0x20, 0xea, 0x3a, 0x69, 0x10,
  0xa2, 0xd8, 0x08, 0x00, 0x2b, 0x30, 0x30, 0x9d
]);

const ATTR_DIRECTORY = 0x0010;
const ATTR_ARCHIVE = 0x0020;

function myComputerItem() {
  const b = Buffer.alloc(20);
  b.writeUInt16LE(20, 0);
  b[2] = 0x1f;
  b[3] = 0x50;
  MY_COMPUTER.copy(b, 4);
  return b;
}

function volumeItem(drive) {
  // drive: "C:" → 名字写成 "C:\"
  const name = Buffer.from(drive.replace(/\\+$/, '') + '\\' + '\0', 'latin1');
  const size = Math.max(25, name.length + 3);
  const b = Buffer.alloc(size);
  b.writeUInt16LE(size, 0);
  b[2] = 0x2f;
  name.copy(b, 3);
  return b;
}

function fileEntry(type, name, attrs, { fileSize = 0, dosDate = 0 } = {}) {
  const short = name.toUpperCase();
  const nameBuf = Buffer.from(short + '\0', 'latin1');
  if (nameBuf.length > 12) {
    throw new Error(`路径段 "${name}" 超过 12 字节，超出本实现范围（需要 Unicode 扩展块）`);
  }
  const b = Buffer.alloc(26);
  b.writeUInt16LE(26, 0);
  b[2] = type;
  b[3] = 0;                 // SortIndex
  b.writeUInt32LE(fileSize, 4);
  b.writeUInt32LE(dosDate, 8);
  b.writeUInt16LE(attrs, 12);
  nameBuf.copy(b, 14);      // PrimaryName 固定 12 字节
  return b;
}

/**
 * 把绝对路径拆成 IDList。
 * @param {string} absPath  例如 "C:\\Windows\\System32\\notepad.exe"
 * @returns {Buffer} 含长度前缀和终止符的完整 IDList
 */
export function buildIdList(absPath) {
  const norm = absPath.replace(/\//g, '\\');
  const m = norm.match(/^([A-Za-z]:)\\(.*)$/);
  if (!m) throw new Error(`只支持本地盘符路径: ${absPath}`);

  const drive = m[1];
  const parts = m[2].split('\\').filter(Boolean);

  const items = [myComputerItem(), volumeItem(drive)];
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    items.push(isLast
      ? fileEntry(0x32, parts[i], ATTR_ARCHIVE)
      : fileEntry(0x31, parts[i], ATTR_DIRECTORY));
  }

  const body = Buffer.concat(items);
  const store = Buffer.alloc(2 + body.length + 2);
  store.writeUInt16LE(body.length + 2, 0);   // 尾部终止符也算在内
  body.copy(store, 2);
  // 最后 2 字节保持 0x0000 终止符
  return store;
}
