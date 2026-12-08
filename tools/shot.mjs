// 用真实时间（非 virtual-time）驱动无头 Chrome：加载页面 → 等待 → 截图 + 读状态
// 用法: node tools/shot.mjs <url> <out.png> [waitMs] [evalExpr]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const url = process.argv[2];
const out = process.argv[3];
const waitMs = Number(process.argv[4] || 3000);
const expr = process.argv[5] || 'JSON.stringify(window.__wbRateBar ? window.__wbRateBar.state : null)';
const PORT = 9444;

function getJson(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 2000 }, (r) => {
      let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wbrb-shot-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--window-size=1100,720', '--no-first-run', '--no-default-browser-check',
  'about:blank'
], { stdio: 'ignore' });

let ws;
try {
  let targets = null;
  for (let i = 0; i < 40 && !targets; i++) {
    await sleep(150);
    try { targets = await getJson('/json/list'); } catch (e) {}
  }
  if (!targets) throw new Error('chrome 未就绪');
  const page = targets.find((t) => t.type === 'page') || targets[0];

  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });

  let id = 0; const pend = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; const t = setTimeout(() => rej(new Error(method + ' timeout')), 8000);
    pend.set(i, (m) => { clearTimeout(t); m.error ? rej(new Error(m.error.message)) : res(m.result); });
    ws.send(JSON.stringify({ id: i, method, params }));
  });

  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(waitMs);

  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  console.log(r.result && r.result.value !== undefined ? r.result.value : JSON.stringify(r));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('saved', out);
} finally {
  try { ws && ws.close(); } catch (e) {}
  chrome.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
}
