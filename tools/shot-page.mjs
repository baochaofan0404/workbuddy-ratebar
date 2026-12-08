#!/usr/bin/env node
/* 给当前 WorkBuddy 窗口截图（走 CDP Page.captureScreenshot）
 * 用法：node tools/shot-page.mjs out.png [--port 9339] [--clip x,y,w,h] [--scale 2]
 */
import fs from 'node:fs';
import http from 'node:http';

const argv = process.argv.slice(2);
const out = argv[0] || 'shot.png';
const opt = (name) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] ? argv[i + 1] : null; };
const port = Number(opt('port') || 9339);

const clipRaw = opt('clip');
const clip = clipRaw ? (() => {
  const [x, y, width, height] = clipRaw.split(',').map(Number);
  return { x, y, width, height, scale: Number(opt('scale') || 1) };
})() : null;

const getJson = (p) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 4000 }, (res) => {
    let s = '';
    res.on('data', (d) => (s += d));
    res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
  });
  req.on('error', reject);
  req.on('timeout', () => { req.destroy(new Error('timeout')); });
});

const list = await getJson('/json/list');
const page = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page')[0];
if (!page) { console.error('没有页面 target'); process.exit(1); }

const data = await new Promise((resolve, reject) => {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('timeout')); }, 15000);
  ws.addEventListener('open', () => {
    const params = { format: 'png' };
    if (clip) params.clip = clip;
    ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params }));
  });
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.id === 1) {
      clearTimeout(timer);
      try { ws.close(); } catch (e) {}
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result.data);
    }
  });
  ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws error')); });
});

fs.writeFileSync(out, Buffer.from(data, 'base64'));
console.log('已保存', out, fs.statSync(out).size, 'bytes');
