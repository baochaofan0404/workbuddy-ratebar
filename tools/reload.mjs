#!/usr/bin/env node
/* 重载 WorkBuddy 渲染层（改了 inject.js 后热更用）
 * 用法：node tools/reload.mjs [--port 9339]
 * 说明：重载只是刷新界面，会话历史保存在本地/云端，不会丢对话内容。
 */
import http from 'node:http';

const argv = process.argv.slice(2);
const port = Number((argv.indexOf('--port') >= 0 && argv[argv.indexOf('--port') + 1]) || 9339);

function getJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 4000 }, (res) => {
      let s = '';
      res.on('data', (d) => (s += d));
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

const list = await getJson('/json/list');
const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page');
if (!pages.length) {
  console.error('没有找到页面 target');
  process.exit(1);
}

for (const t of pages) {
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('timeout')); }, 8000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Page.reload', params: { ignoreCache: false } }));
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.id === 1) { clearTimeout(timer); try { ws.close(); } catch (e) {} resolve(); }
    });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('ws error')); });
  });
  console.log('已重载:', (t.title || '').slice(0, 24), t.id.slice(0, 8));
}
