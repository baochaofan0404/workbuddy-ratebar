/* 安装状态自检：快捷方式有没有被接管、自启有没有装上、守护还活着吗。
 * 用法：node tools/status.mjs
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseLnk } from './lnk.mjs';

const BASE = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.WB_RB_PORT || 9339);

const targets = [
  ['桌面', path.join(os.homedir(), 'Desktop', 'WorkBuddy.lnk')],
  ['开始菜单', path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'WorkBuddy.lnk')]
];

for (const [label, file] of targets) {
  if (!fs.existsSync(file)) { console.log(`${label.padEnd(6)} 不存在: ${file}`); continue; }
  try {
    const i = parseLnk(fs.readFileSync(file));
    const shimmed = String(i.arguments || '').toLowerCase().includes('launch.vbs');
    console.log(`${label.padEnd(6)} ${shimmed ? '已接管' : '未接管'}  target=${i.target}`);
    if (i.arguments) console.log(`${''.padEnd(7)}args=${i.arguments}`);
    if (i.iconLocation) console.log(`${''.padEnd(7)}icon=${i.iconLocation}`);
  } catch (e) {
    console.log(`${label.padEnd(6)} 解析失败: ${e.message}`);
  }
}

const guard = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'WorkBuddy-RateBar.vbs');
console.log(`自启   ${fs.existsSync(guard) ? '已安装' : '未安装'}  ${guard}`);

const pidFile = path.join(BASE, 'logs', 'agent.pid');
let alive = false;
try {
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (pid) { try { process.kill(pid, 0); alive = true; } catch (e) {} }
  console.log(`守护   ${alive ? '运行中 pid=' + pid : '未运行'}`);
} catch (e) {
  console.log('守护   未运行（无 pid 文件）');
}

await new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port: PORT }, () => { s.destroy(); resolve(); });
  s.on('error', () => { console.log(`端口   ${PORT} 未监听（WorkBuddy 没带调试端口启动）`); resolve(); });
  s.setTimeout(1500, () => { s.destroy(); resolve(); });
  if (!s.connecting && s.readyState === 'open') resolve();
});
