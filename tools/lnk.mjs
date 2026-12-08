/* ============================================================================
 * 最小的 Windows Shell Link (.lnk) 读写器 —— 零依赖，不碰 COM / cscript。
 *
 * 为什么要自己写：
 *   自动启动需要把「WorkBuddy.lnk」的目标改成启动器（wscript + launch.vbs）。
 *   常规做法是 WScript.Shell COM / PowerShell，但这两条路在受管环境里经常被
 *   安全策略拦掉；而且开源项目里多一个「运行系统脚本宿主」的依赖也难看。
 *   lnk 是有文档的二进制格式，直接按规范拼字节最省事：[MS-SHLLINK]。
 *
 * 本实现覆盖本场景需要的子集：
 *   Header + LinkInfo(VolumeIDAndLocalBasePath, ANSI + Unicode) + StringData
 *   不写 LinkTargetIDList —— Explorer 会回退到 LinkInfo 里的绝对路径，
 *   普通的「双击启动程序」完全够用（没有任何 shell 集成特性依赖 IDList）。
 * ========================================================================== */

import fs from 'node:fs';

const CLSID_SHELL_LINK = Buffer.from([
  0x01, 0x14, 0x02, 0x00, // 00021401
  0x00, 0x00,             // 0000
  0x00, 0x00,             // 0000
  0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 // C000000000046
]);

const F_HAS_ID_LIST = 0x00000001;
const F_HAS_LINK_INFO = 0x00000002;
const F_HAS_NAME = 0x00000004;
const F_HAS_WORKING_DIR = 0x00000010;
const F_HAS_ARGUMENTS = 0x00000020;
const F_HAS_ICON_LOCATION = 0x00000040;
const F_IS_UNICODE = 0x00000080;

export function buildLnk({ target, args = '', workDir = '', icon = '', iconIndex = 0, desc = '', idList = null }) {
  if (!target) throw new Error('target is required');

  const parts = [];
  const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); parts.push(b); };
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); parts.push(b); };
  const u64zero = () => parts.push(Buffer.alloc(8));
  const str = (s) => {
    u16(s.length);
    parts.push(Buffer.from(s, 'utf16le'));
  };

  /* ---------------------------------------------------------------- Header */
  let flags = F_HAS_LINK_INFO | F_HAS_WORKING_DIR | F_IS_UNICODE;
  if (idList) flags |= F_HAS_ID_LIST;
  if (desc) flags |= F_HAS_NAME;
  if (args) flags |= F_HAS_ARGUMENTS;
  if (icon) flags |= F_HAS_ICON_LOCATION;

  u32(0x4c);                        // HeaderSize
  parts.push(CLSID_SHELL_LINK);
  u32(flags);
  u32(0x20);                        // FILE_ATTRIBUTE_ARCHIVE
  u64zero(); u64zero(); u64zero();  // Creation / Access / Write time
  u32(0);                           // FileSize
  u32(iconIndex);
  u32(1);                           // ShowCommand = SW_SHOWNORMAL
  u16(0); u16(0); u32(0); u32(0);   // HotKey / Reserved

  if (idList) parts.push(idList);

  /* -------------------------------------------------------------- LinkInfo */
  // VolumeID 固定 17 字节：size, driveType(DRIVE_FIXED), serial, labelOffset, 空卷标
  const volumeId = Buffer.alloc(17);
  volumeId.writeUInt32LE(17, 0);
  volumeId.writeUInt32LE(3, 4);
  volumeId.writeUInt32LE(0, 8);
  volumeId.writeUInt32LE(0x10, 12);
  volumeId.write('\0', 16, 'latin1');

  const ansiPath = Buffer.concat([Buffer.from(target, 'latin1'), Buffer.from([0])]);
  const ansiSuffix = Buffer.from([0]);
  const uniPath = Buffer.concat([Buffer.from(target, 'utf16le'), Buffer.from([0, 0])]);
  const uniSuffix = Buffer.from([0, 0]);

  const headerSize = 0x24;
  const offVolume = headerSize;
  const offAnsiPath = offVolume + volumeId.length;
  const offAnsiSuffix = offAnsiPath + ansiPath.length;
  const offUniPath = offAnsiSuffix + ansiSuffix.length;
  const offUniSuffix = offUniPath + uniPath.length;
  const linkInfoSize = offUniSuffix + uniSuffix.length;

  const infoHeader = Buffer.alloc(headerSize);
  infoHeader.writeUInt32LE(linkInfoSize, 0);
  infoHeader.writeUInt32LE(headerSize, 4);
  infoHeader.writeUInt32LE(0x1, 8);        // VolumeIDAndLocalBasePath
  infoHeader.writeUInt32LE(offVolume, 12);
  infoHeader.writeUInt32LE(offAnsiPath, 16);
  infoHeader.writeUInt32LE(0, 20);         // CommonNetworkRelativeLinkOffset
  infoHeader.writeUInt32LE(offAnsiSuffix, 24);
  infoHeader.writeUInt32LE(offUniPath, 28);
  infoHeader.writeUInt32LE(offUniSuffix, 32);

  parts.push(Buffer.concat([infoHeader, volumeId, ansiPath, ansiSuffix, uniPath, uniSuffix]));

  /* ------------------------------------------------------------ StringData */
  // 顺序由规范固定：NAME → RELATIVE → WORKING_DIR → ARGUMENTS → ICON
  if (desc) str(desc);
  str(workDir);
  if (args) str(args);
  if (icon) str(icon);

  return Buffer.concat(parts);
}

export function writeLnk(file, opts) {
  const buf = buildLnk(opts);
  fs.writeFileSync(file, buf);
  return buf.length;
}

/* ------------------------------------------------------------------ 回读 */
export function parseLnk(buf) {
  const head = {
    headerSize: buf.readUInt32LE(0),
    flags: buf.readUInt32LE(20),
    iconIndex: buf.readUInt32LE(56),
    showCommand: buf.readUInt32LE(60)
  };
  let p = head.headerSize;
  if (head.flags & 0x1) { // 有 IDList 才存在的长度前缀
    const idlSize = buf.readUInt16LE(p);
    p += 2 + idlSize;
  }

  const out = { ...head, target: '', volumeLabel: '', strings: [] };

  if (head.flags & F_HAS_LINK_INFO) {
    const size = buf.readUInt32LE(p);
    const hdrSize = buf.readUInt32LE(p + 4);
    const liFlags = buf.readUInt32LE(p + 8);
    if (liFlags & 0x1) {
      const aOff = buf.readUInt32LE(p + 16);
      const uOff = hdrSize >= 0x24 ? buf.readUInt32LE(p + 28) : 0;
      const readCStr = (o) => {
        let e = o;
        while (e < p + size && buf[e] !== 0) e++;
        return buf.toString('latin1', o, e);
      };
      const readUStr = (o) => {
        if (!o) return '';
        let e = o;
        while (e + 1 < p + size && !(buf[e] === 0 && buf[e + 1] === 0)) e += 2;
        return buf.toString('utf16le', o, e);
      };
      // 这两个 offset 都相对于 LinkInfo 结构起点，读的时候要加回 p
      out.target = readUStr(uOff ? p + uOff : 0) || readCStr(p + aOff);
    }
    p += size;
  }

  const ORDER = ['name', 'relativePath', 'workingDir', 'arguments', 'iconLocation'];
  const FIELDS = [F_HAS_NAME, 0x8, F_HAS_WORKING_DIR, F_HAS_ARGUMENTS, F_HAS_ICON_LOCATION];
  for (let i = 0; i < FIELDS.length; i++) {
    if (!(head.flags & FIELDS[i])) continue;
    const len = buf.readUInt16LE(p);
    p += 2;
    const s = head.flags & F_IS_UNICODE
      ? buf.toString('utf16le', p, p + len * 2)
      : buf.toString('latin1', p, p + len);
    p += head.flags & F_IS_UNICODE ? len * 2 : len;
    out[ORDER[i]] = s;
    out.strings.push([ORDER[i], s]);
  }

  out.bytesRead = p;
  out.totalSize = buf.length;
  return out;
}
