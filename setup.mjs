#!/usr/bin/env node
/* ============================================================================
 * WorkBuddy RateBar - 自动启动安装器
 *
 *   node setup.mjs              安装：设环境变量 + 装开机自启
 *   node setup.mjs --quiet      静默（供守护自愈调用）
 *   node setup.mjs --shim       额外接管快捷方式（旧版本兜底，一般不需要）
 *   node setup.mjs --uninstall  全部还原
 *
 * 为什么优先用环境变量：
 *   WorkBuddy 主进程里有一段官方逻辑（main/index.js）：
 *       const n = process.env.WORKBUDDY_REMOTE_DEBUGGING_PORT
 *       if (n && /^\d+$/.test(n)) app.commandLine.appendSwitch('remote-debugging-port', n)
 *   也就是只要用户环境里有这个变量，应用自己就会开调试端口 —— 不管从哪个入口
 *   （桌面、任务栏、开始菜单搜索、更新后自动重启）启动都成立，一个字节的
 *   安装目录都不用动。快捷方式接管只在旧版本没有这段逻辑时才作为兜底。
 * ========================================================================== */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeLnk, parseLnk } from './tools/lnk.mjs';
import { buildIdList } from './tools/idl.mjs';

const BASE = path.dirname(fileURLToPath(import.meta.url));
const WB_ROOT = path.resolve(BASE, '..');
const LOG_FILE = path.join(BASE, 'logs', 'install.log');

const argv = process.argv.slice(2);
const QUIET = argv.includes('--quiet');
const UNINSTALL = argv.includes('--uninstall');
const WITH_SHIM = argv.includes('--shim');

const portIdx = argv.indexOf('--port');
const PORT = Number(portIdx >= 0 ? argv[portIdx + 1] : (process.env.WB_RB_PORT || 9339));

const ENV_NAME = 'WORKBUDDY_REMOTE_DEBUGGING_PORT';

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const SCRIPT_HOST = path.join(SYSTEM32, 'wscript.exe');
const LAUNCH_VBS = path.join(BASE, 'launch.vbs');
const ICON_SRC = path.join(WB_ROOT, 'WorkBuddy.exe');

const DESKTOP = path.join(os.homedir(), 'Desktop');
const PROGRAMS = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const STARTUP = path.join(PROGRAMS, 'Startup');

const LNK_TARGETS = [
  path.join(DESKTOP, 'WorkBuddy.lnk'),
  path.join(PROGRAMS, 'WorkBuddy.lnk')
];
const STARTUP_GUARD = path.join(STARTUP, 'WorkBuddy-RateBar.vbs');

let ok = 0, skip = 0, fail = 0;

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  if (!QUIET) console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) { /* ignore */ }
}

function cleanEnv() {
  const e = { ...process.env };
  delete e.ELECTRON_RUN_AS_NODE;
  delete e.NODE_OPTIONS;
  return e;
}

/* --------------------------------------------------- 用户环境变量（主方案） */
function setEnvPort(value) {
  // 用 .NET API 而不是 reg.exe：它会广播 WM_SETTINGCHANGE，
  // Explorer 收到后立刻刷新环境块，新启动的程序马上就能继承到
  const expr = value === null
    ? `[Environment]::SetEnvironmentVariable('${ENV_NAME}',$null,'User')`
    : `[Environment]::SetEnvironmentVariable('${ENV_NAME}','${value}','User')`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expr],
      { windowsHide: true, timeout: 25000, env: cleanEnv() });
    if (value === null) {
      log(`ok    已移除环境变量 ${ENV_NAME}`);
    } else {
      log(`ok    环境变量 ${ENV_NAME}=${value}`);
    }
    ok++;
    return true;
  } catch (e) {
    log(`FAIL  写环境变量失败 : ${e.message}`);
    fail++;
    return false;
  }
}

/* --------------------------------------------------------- 开机自启（守护） */
function installGuard() {
  const src = path.join(BASE, 'guard.vbs');
  if (!fs.existsSync(src)) {
    log('FAIL  guard.vbs 不存在');
    fail++;
    return;
  }
  try {
    // guard.vbs 会被丢进 shell:startup，那里没有 context 能推出项目路径，
    // 所以安装时把占位符替换成真实路径（VBScript 里反斜杠不需要转义）
    const content = fs.readFileSync(src, 'utf8').replaceAll('__RATEBAR_HOME__', BASE);
    fs.mkdirSync(STARTUP, { recursive: true });
    fs.writeFileSync(STARTUP_GUARD, content, 'utf8');
    log(`ok    开机自启 ${STARTUP_GUARD}`);
    ok++;
  } catch (e) {
    log(`FAIL  自启安装失败 : ${e.message}`);
    fail++;
  }
}

function removeGuard() {
  if (!fs.existsSync(STARTUP_GUARD)) return;
  try {
    fs.unlinkSync(STARTUP_GUARD);
    log('ok    已移除开机自启');
    ok++;
  } catch (e) {
    log(`FAIL  移除自启失败 : ${e.message}`);
    fail++;
  }
}

/* ------------------------------------------------- 快捷方式接管（可选兜底） */
function alreadyShimmed(file) {
  try {
    const info = parseLnk(fs.readFileSync(file));
    return info.target.toLowerCase() === SCRIPT_HOST.toLowerCase() &&
      String(info.arguments || '').toLowerCase().includes('launch.vbs');
  } catch (e) {
    return false;
  }
}

function shim(file) {
  if (!fs.existsSync(file)) { log(`miss  ${file}`); return; }

  let info;
  try {
    info = parseLnk(fs.readFileSync(file));
  } catch (e) {
    log(`FAIL  解析失败（保留原样） ${file} : ${e.message}`);
    fail++;
    return;
  }

  if (alreadyShimmed(file)) { log(`skip  已接管 ${file}`); skip++; return; }
  if (!info.target) { log(`skip  AUMID 快捷方式 ${file}`); skip++; return; }

  const bak = file + '.ratebar-bak';
  if (!fs.existsSync(bak)) {
    try { fs.copyFileSync(file, bak); } catch (e) {
      log(`FAIL  备份失败 ${file} : ${e.message}`); fail++; return;
    }
  }

  try {
    writeLnk(file, {
      target: SCRIPT_HOST,
      args: `"${LAUNCH_VBS}"`,
      workDir: WB_ROOT,
      icon: ICON_SRC,
      iconIndex: 0,
      desc: 'WorkBuddy (RateBar)',
      // 没有 IDList 时 Explorer 只弹属性面板、不执行 —— 必须带上
      idList: buildIdList(SCRIPT_HOST)
    });
    log(`ok    已接管 ${file}  (原目标 ${info.target})`);
    ok++;
  } catch (e) {
    log(`FAIL  写入失败 ${file} : ${e.message}`);
    fail++;
  }
}

function restoreLink(file) {
  const bak = file + '.ratebar-bak';
  if (!fs.existsSync(bak)) return;
  try {
    fs.copyFileSync(bak, file);
    fs.unlinkSync(bak);
    log(`ok    已还原 ${file}`);
    ok++;
  } catch (e) {
    log(`FAIL  还原失败 ${file} : ${e.message}`);
    fail++;
  }
}

/* ------------------------------------------------------------- 主流程 */
log(`==== ${UNINSTALL ? 'uninstall' : 'install'} ====`);

if (UNINSTALL) {
  setEnvPort(null);
  removeGuard();
  for (const f of LNK_TARGETS) restoreLink(f);
} else {
  setEnvPort(String(PORT));
  installGuard();
  if (WITH_SHIM) for (const f of LNK_TARGETS) shim(f);
}

log(`---- ok=${ok} skip=${skip} fail=${fail}`);

if (!QUIET) {
  console.log('');
  if (UNINSTALL) {
    console.log('RateBar 自动启动已移除。');
  } else {
    console.log(`环境变量 ${ENV_NAME}=${PORT} 已写入用户环境。`);
    console.log('从现在起 WorkBuddy 每次启动都会自己开好调试端口，');
    console.log('注入守护也随登录自动起 —— 不需要你再做任何操作。');
    console.log('');
    console.log('正在运行的实例仍需重启一次才会带端口。');
  }
}

process.exit(fail > 0 && !QUIET ? 1 : 0);
