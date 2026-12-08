#!/usr/bin/env node
/* ============================================================================
 * WorkBuddy RateBar 注入器（CDP，零依赖，Node 22+ 内置 WebSocket）
 *
 *   1. 连 http://127.0.0.1:<port>/json/list 枚举页面 target
 *   2. 用 WebSocket 连上 webSocketDebuggerUrl
 *   3. Runtime.evaluate 注入 inject.js（幂等，重复注入会自己拆旧实例）
 *   4. 常驻轮询：页面刷新 / 新窗口 / 应用重渲染后自动补注
 *
 * 用法：
 *   node agent.mjs                       # 默认端口 9339，常驻
 *   node agent.mjs --port 9339 --once     # 只注一次
 *   node agent.mjs --eval "document.title" # 在客户端页面里执行一段表达式并打印结果
 *
 * 为什么不用 Page.addScriptToEvaluateOnNewDocument：
 *   该注册会跟着 Target 生命周期活下去，脚本一改就得手工 remove，重启后容易
 *   叠加历史版本。这里每次都用磁盘上最新的 inject.js 重新 evaluate 一次，行为可预期。
 * ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INJECT_PATH = path.join(__dirname, 'inject.js');
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'agent.log');

/* --------------------------------------------------------------- 参数解析 */
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return def;
}
const PORT = Number(arg('port', process.env.WB_RB_PORT || 9339));
const ONCE = argv.includes('--once');
const EVAL_EXPR = arg('eval', null);
const VERBOSE = argv.includes('--verbose') || argv.includes('-v');
// 守护模式：长期驻留，WorkBuddy 起来才干活，退出后继续等
const DAEMON = argv.includes('--daemon') || (!ONCE && !EVAL_EXPR);
const PID_FILE = path.join(__dirname, 'logs', 'agent.pid');

// 单实例：登录自启（guard.vbs）和启动器（launch.vbs）都会拉一次，
// 谁先到谁留下，后来者看到存活的 pid 就直接退出。
if (DAEMON) {
  try {
    const prev = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (prev && prev !== process.pid) {
      let alive = false;
      try { process.kill(prev, 0); alive = true; } catch (e) { alive = false; }
      if (alive) { console.log(`已有注入器在跑 (pid ${prev})，本次退出`); process.exit(0); }
    }
  } catch (e) { /* 没有 pid 文件就是第一次 */ }
}

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  if (DAEMON) {
    fs.writeFileSync(PID_FILE, String(process.pid));
    const clean = () => {
      try {
        // 只清理属于自己的 pid 文件，别把后来者踩掉
        if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
      } catch (e) {}
    };
    process.on('exit', clean);
  }
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
} catch (e) { /* ignore */ }

/* ----------------------------------------------------------------- 日志 */
let logFd = null;
function log(...args) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ` + args.map(String).join(' ');
  if (VERBOSE || !ONCE) console.log(line);
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    if (logFd === null) logFd = fs.openSync(LOG_FILE, 'a');
    fs.writeSync(logFd, line + '\n');
    if (fs.fstatSync(logFd).size > 1_000_000) {
      fs.closeSync(logFd); logFd = null;
      fs.renameSync(LOG_FILE, LOG_FILE.replace('.log', '.1.log'));
    }
  } catch (e) { /* 日志失败不影响主流程 */ }
}

/* ------------------------------------------------------------- HTTP 小工具 */
function httpGetJson(pathname, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: pathname, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('bad json: ' + body.slice(0, 120))); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------- CDP 客户端 */
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
  }

  connect(timeout = 5000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('ws connect timeout')); }, timeout);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        this._bind();
        resolve(this);
      });
      ws.addEventListener('error', (e) => {
        clearTimeout(timer);
        reject(new Error('ws error: ' + (e && e.message ? e.message : 'unknown')));
      });
    });
  }

  _bind() {
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'cdp error'));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('ws closed')); }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeout = 8000) {
    if (!this.ws || this.closed) return Promise.reject(new Error('not connected'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timeout')); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(timer); reject(e); }
    });
  }

  async evaluate(expression, { returnByValue = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue,
      awaitPromise: false,
      includeCommandLineAPI: false,
      silent: true
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || 'evaluate exception');
    }
    return returnByValue ? r.result.value : r.result;
  }

  close() { try { this.ws && this.ws.close(); } catch (e) {} }
}

/* ------------------------------------------------------------- target 筛选 */
function isAppPage(t) {
  if (!t || t.type !== 'page') return false;
  const url = t.url || '';
  if (!url || url === 'about:blank') return false;
  if (url.startsWith('devtools://')) return false;
  if (/screenshot-editor|pdfjs|markdown-shared-guest|splash\.html|update-window/.test(url)) return false;
  // WorkBuddy 的 Chromium 窗口都加载 renderer/index.html（可能带 query）
  return /index\.html/.test(url) || /WorkBuddy/i.test(t.title || '');
}

/* ----------------------------------------------------------------- 注入 */
let injectSource = '';
let VER = '1.1.0';
let INJECT_HASH = '';
function readInject() {
  const src = fs.readFileSync(INJECT_PATH, 'utf8');
  const h = crypto.createHash('sha1').update(src).digest('hex').slice(0, 12);
  if (h !== INJECT_HASH) {
    INJECT_HASH = h;
    // 把构建指纹塞进源码，页面据此判断"这份代码是不是最新的"
    injectSource = src.replaceAll('__WBRB_BUILD__', h);
    const m = src.match(/const VERSION = '([^']+)'/);
    if (m) VER = m[1];
  }
  return injectSource;
}

// 期望的页面内实例指纹：版本 + 构建 hash
const expected = () => VER + '#' + INJECT_HASH;

const PROBE = '(() => { try { const r = window.__wbRateBar; return r ? (r.version + "#" + (r.build || "")) : ""; } catch (e) { return ""; } })()';

// 持久接管一个窗口：
//   1) Page.addScriptToEvaluateOnNewDocument 把 inject.js 送到"文档创建之前"执行
//      —— 这是唯一能挂上 WebSocket 的时机，等页面加载完再注入就晚了；
//   2) 当前已存在的文档再 Runtime.evaluate 补一次。
// 连接保持不断开，否则 CDP 会话结束、注册的脚本就失效了。
async function attach(target) {
  if (!injectSource) readInject();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  let regId = null;
  let preDocError = '';
  try {
    await cdp.send('Page.enable', {}, 5000);
    const r = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: injectSource }, 15000);
    regId = r && r.identifier;
  } catch (e) {
    preDocError = e.message;
  }

  const ver = await cdp.evaluate(PROBE);
  if (ver !== expected()) {
    await cdp.evaluate(injectSource, { returnByValue: false });
  }
  const after = await cdp.evaluate(PROBE);
  if (!after) throw new Error('注入后未检测到实例（可能被 CSP 或异常打断）');
  return { cdp, regId, ver: after, preDocError, hash: INJECT_HASH, at: Date.now() };
}

async function injectInto(target, { force = false } = {}) {
  if (!injectSource) readInject();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    const ver = await cdp.evaluate(PROBE);
    if (ver === expected() && !force) return { skipped: true };
    await cdp.evaluate(injectSource, { returnByValue: false });
    const after = await cdp.evaluate(PROBE);
    if (!after) throw new Error('inject 后未检测到实例（可能被 CSP 或异常打断）');
    return { injected: true, version: after };
  } finally {
    cdp.close();
  }
}

/* ----------------------------------------------------------------- 主循环 */
async function listTargets() {
  const list = await httpGetJson('/json/list');
  return Array.isArray(list) ? list.filter(isAppPage) : [];
}

async function runOnce({ force = false } = {}) {
  const targets = await listTargets();
  if (!targets.length) { log('没有找到 WorkBuddy 页面 target'); return 0; }
  let n = 0;
  for (const t of targets) {
    try {
      const r = await injectInto(t, { force });
      if (r.injected) { n++; log('注入成功', (t.title || '').slice(0, 24), t.id.slice(0, 8)); }
    } catch (e) {
      log('注入失败', (t.title || '').slice(0, 24), e.message);
    }
  }
  return n;
}

async function evalOnFirst(expr) {
  const targets = await listTargets();
  if (!targets.length) throw new Error('没有找到 WorkBuddy 页面 target');
  const cdp = new Cdp(targets[0].webSocketDebuggerUrl);
  await cdp.connect();
  try {
    const v = await cdp.evaluate(expr);
    console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    return v;
  } finally { cdp.close(); }
}

async function waitForPort(maxMs = 60000) {
  const t0 = Date.now();
  let warned = false;
  while (Date.now() - t0 < maxMs) {
    try { await httpGetJson('/json/version', 1500); return true; } catch (e) {
      if (!warned) { log(`等待调试端口 127.0.0.1:${PORT} …（WorkBuddy 需带 --remote-debugging-port 启动）`); warned = true; }
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return false;
}

/* ------------------------------------------------ 守护模式的"为什么会没有条" */
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// WorkBuddy 的宿主进程会带一堆只对该进程有意义的变量；
// 传给子进程前清掉，避免子 node 被当成 Electron 应用去跑
function cleanEnv() {
  const e = { ...process.env };
  delete e.ELECTRON_RUN_AS_NODE;
  delete e.NODE_OPTIONS;
  return e;
}

function workbuddyRunning() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq WorkBuddy.exe', '/NH'],
      { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        resolve(!err && /WorkBuddy\.exe/i.test(String(stdout || '')));
      });
  });
}

// 快捷方式被应用更新改动过时，把入口重新接回来（幂等，setup 自己会跳过已接管的）
let lastHealAt = 0;
function healShortcuts() {
  if (Date.now() - lastHealAt < 5 * 60_000) return;
  lastHealAt = Date.now();
  const script = path.join(__dirname, 'setup.mjs');
  if (!fs.existsSync(script)) return;
  execFile(process.execPath, [script, '--quiet'],
    { windowsHide: true, timeout: 30000, env: cleanEnv() }, (err) => {
      log(err ? '入口自愈失败：' + err.message : '入口自愈已执行（若刚才被改动过，下次启动即生效）');
    });
}

async function main() {
  if (EVAL_EXPR) {
    if (!(await waitForPort(15000))) { console.error('调试端口未开放，无法执行表达式'); process.exit(2); }
    try { await evalOnFirst(EVAL_EXPR); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); }
  }

  if (DAEMON) {
    log(`守护启动 (pid ${process.pid})，等待 WorkBuddy 带来调试端口 ${PORT} …`);
    // 没有上限：登录后可能很久才打开 WorkBuddy
    while (!(await waitForPort(Infinity))) { /* 不会返回 false */ }
  } else if (!(await waitForPort(60000))) {
    console.error(`[ERROR] 端口 ${PORT} 一直没起来。WorkBuddy 需要带 --remote-debugging-port=${PORT} 启动。`);
    process.exit(2);
  }
  log(`端口 ${PORT} 已就绪，开始注入（v1.0.0）`);

  if (ONCE) {
    const n = await runOnce({ force: true });
    log(`一次性注入完成：${n} 个窗口`);
    process.exit(n > 0 ? 0 : 1);
  }

  // 常驻：为每个窗口维持一条 CDP 长连接
  // 长连接不能断 —— Page.addScriptToEvaluateOnNewDocument 注册的脚本随会话存活，
  // 断了页面刷新时就抓不到 WebSocket 了。
  const conns = new Map();  // targetId -> { cdp, regId, ver, at }
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let misses = 0;            // 连续拿不到 target 的次数
  let lastIdleLogAt = 0;     // "应用没开" 的日志节流
  let lastStuckLogAt = 0;    // "开了但没端口" 的日志节流

  while (!stopping) {
    try {
      const targets = await listTargets();
      if (misses > 0) log('调试端口恢复，继续注入');
      misses = 0;

      for (const t of targets) {
        const e = conns.get(t.id);

        // 1) 新窗口 / 连接已断：重新接管
        if (!e || e.cdp.closed) {
          try {
            readInject();  // 每次重读，改了 inject.js 直接热更
            const a = await attach(t);
            conns.set(t.id, a);
            log(`已接管 ${(t.title || '').slice(0, 24)} v${VER} 前置脚本=${a.regId ? 'ok' : 'FAIL'}` +
              (a.preDocError ? ' (' + a.preDocError + ')' : ''));
          } catch (err) {
            log('接管失败', (t.title || '').slice(0, 24), err.message);
            conns.delete(t.id);
          }
          continue;
        }

        // 2) 活着：每 30s 探一次，页面刷新或版本不符就补注
        if (Date.now() - e.at < 30000) continue;
        e.at = Date.now();
        try {
          readInject();
          // inject.js 改过 → 必须重建会话，让前置脚本换成新源码（否则页面刷新还在跑旧脚本）
          if (e.hash !== INJECT_HASH) {
            try { e.cdp.close(); } catch (_) { /* ignore */ }
            conns.delete(t.id);
            log('inject.js 有变更，重建注入会话');
            continue;
          }
          const v = await e.cdp.evaluate(PROBE);
          if (v !== expected()) {
            await e.cdp.evaluate(injectSource, { returnByValue: false });
            e.ver = await e.cdp.evaluate(PROBE);
            log('已补注', (t.title || '').slice(0, 24), 'v' + e.ver);
          }
        } catch (err) {
          try { e.cdp.close(); } catch (_) { /* ignore */ }
          conns.delete(t.id);
        }
      }

      // 清理已关闭窗口
      const alive = new Set(targets.map((t) => t.id));
      for (const k of [...conns.keys()]) {
        if (!alive.has(k)) {
          try { conns.get(k).cdp.close(); } catch (_) { /* ignore */ }
          conns.delete(k);
        }
      }
    } catch (e) {
      // 端口不可用：可能应用关了、重启中，或者这次是没带端口的启动方式
      misses++;
      if (misses >= 3 && DAEMON) {
        const running = await workbuddyRunning();
        if (running) {
          if (Date.now() - lastStuckLogAt > 5 * 60_000) {
            lastStuckLogAt = Date.now();
            log('WorkBuddy 在跑，但调试端口不通 —— 这次启动没走已接管的入口，本轮不会有速率条');
            healShortcuts(); // 顺手把入口接回去，下次启动生效
          }
        } else if (Date.now() - lastIdleLogAt > 30 * 60_000) {
          lastIdleLogAt = Date.now();
          log('WorkBuddy 未运行，守护继续等待');
        }
        for (const [k, v] of conns) { try { v.cdp.close(); } catch (_) {} }
        conns.clear();
      }
      await sleep(2000);
      continue;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  for (const [, v] of conns) { try { v.cdp.close(); } catch (_) {} }
  log('退出');
}

main().catch((e) => { console.error('[FATAL]', e.message); process.exit(1); });
