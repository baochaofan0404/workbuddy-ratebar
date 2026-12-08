/* lnk 读写自检。
 *
 *   node tools/lnk-selftest.mjs         生成 %TEMP%\ratebar-lnktest.lnk 并回读校验
 *   node tools/lnk-selftest.mjs --clean 删掉它
 *
 * 想确认「生成的 lnk 真的能被 Explorer 执行」，就运行一次然后双击那个文件，
 * 记事本会弹出来。缺 LinkTargetIDList 的 lnk 只会弹出属性面板，不会执行 ——
 * 这个坑踩过，所以留了这个自检。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildLnk, parseLnk } from './lnk.mjs';
import { buildIdList } from './idl.mjs';

const target = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
const out = path.join(os.tmpdir(), 'ratebar-lnktest.lnk');

if (process.argv.includes('--clean')) {
  try { fs.unlinkSync(out); console.log('removed', out); } catch (e) { console.log('nothing to remove'); }
  process.exit(0);
}

const idList = buildIdList(target);
const buf = buildLnk({
  target,
  args: '',
  workDir: path.dirname(target),
  icon: target,
  iconIndex: 0,
  desc: 'ratebar lnk self test',
  idList
});

const back = parseLnk(buf);
const checks = [
  ['target', back.target, target],
  ['workingDir', back.workingDir, path.dirname(target)],
  ['icon', back.iconLocation, target],
  ['consumed all bytes', String(back.bytesRead), String(buf.length)]
];

let bad = 0;
for (const [name, got, want] of checks) {
  const ok = String(got).toLowerCase() === String(want).toLowerCase();
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${got}${ok ? '' : ' != ' + want}`);
}

fs.writeFileSync(out, buf);
console.log(`\nwritten ${buf.length} bytes -> ${out}`);
console.log('双击它，记事本弹出来就说明 IDList 构造正确。');
process.exit(bad === 0 ? 0 : 1);
